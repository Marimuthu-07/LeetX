import { spawn, type ChildProcess } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';

export interface SignalTarget {
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  off(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

export interface ProcessRunOptions {
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly maxLineBytes?: number | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly stdin?: string | undefined;
  readonly onStdoutLine?: ((line: string) => void) | undefined;
  readonly killGraceMs?: number | undefined;
  readonly settleDeadlineMs?: number | undefined;
  readonly signalTarget?: SignalTarget | undefined;
  readonly onAbort?: (() => void) | undefined;
}

export interface ProcessRunResult {
  readonly found: boolean;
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

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = 64 * 1024;
const DEFAULT_KILL_GRACE_MS = 250;
const DEFAULT_SETTLE_DEADLINE_MS = 250;
const POST_EXIT_DRAIN_MS = 50;

/**
 * Resolves an executable on PATH without spawning a shell.
 */
export async function resolveExecutable(command: string): Promise<string | null> {
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    try {
      await access(command, fsConstants.X_OK);
      return command;
    } catch {
      return null;
    }
  }

  const pathEnv = process.env.PATH ?? '';
  const pathDirs = pathEnv.split(path.delimiter).filter((dir) => dir.length > 0);
  const isWindows = process.platform === 'win32';
  const extensions = isWindows
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];

  for (const dir of pathDirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${command}${ext}`);
      try {
        await access(candidate, isWindows ? fsConstants.F_OK : fsConstants.X_OK);
        return candidate;
      } catch {
        // Try next candidate
      }
    }
  }

  return null;
}

function signalProcessGroup(
  child: ChildProcess,
  signal: 'SIGTERM' | 'SIGKILL',
  isExited: () => boolean,
): void {
  if (isExited() || child.pid === undefined) {
    return;
  }

  if (process.platform === 'win32') {
    if (signal === 'SIGKILL') {
      try {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          shell: false,
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.on('error', () => {
          if (!isExited()) {
            child.kill('SIGKILL');
          }
        });
        killer.unref();
      } catch {
        if (!isExited()) {
          child.kill('SIGKILL');
        }
      }
      return;
    }

    if (!isExited()) {
      child.kill(signal);
    }
    return;
  }

  // On POSIX, child was spawned with detached: true (pgid === pid), allowing group signaling.
  // Limitation: this is NOT a security sandbox; a child calling setsid() creates a new session
  // and escapes process-group termination.
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== 'ESRCH' && !isExited()) {
      try {
        child.kill(signal);
      } catch {
        // Ignore if process exited concurrently.
      }
    }
  }
}

/**
 * Runs a subprocess directly (shell: false) with optional stdin, process-group timeout/truncation
 * termination, line-buffered stdout streaming, and bounded output capture.
 */
export function runProcess(
  command: string,
  args: readonly string[],
  options: ProcessRunOptions = {},
): Promise<ProcessRunResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const maxLineBytes = Math.max(1, options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES);
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const settleDeadlineMs = options.settleDeadlineMs ?? DEFAULT_SETTLE_DEADLINE_MS;
  const startedAt = performance.now();

  return new Promise((resolve) => {
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let outputLimitExceeded = false;
    let timedOut = false;
    let terminationStarted = false;
    let exited = false;
    let settled = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let lineBuffer = '';
    let lineCapped = false;

    const isPosix = process.platform !== 'win32';
    const hasStdin = options.stdin !== undefined;

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      detached: isPosix,
      stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let escalationTimer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;

    const signalTarget: SignalTarget = options.signalTarget ?? process;

    const onSignal = (): void => {
      options.onAbort?.();
      startTermination('abort');
    };

    signalTarget.on('SIGINT', onSignal);
    signalTarget.on('SIGTERM', onSignal);

    const clearAllTimers = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (escalationTimer !== undefined) {
        clearTimeout(escalationTimer);
        escalationTimer = undefined;
      }
      if (settleTimer !== undefined) {
        clearTimeout(settleTimer);
        settleTimer = undefined;
      }
    };

    const emitLine = (rawLine: string): void => {
      if (!options.onStdoutLine) {
        return;
      }
      const clean = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const capped = clean.length > maxLineBytes ? clean.slice(0, maxLineBytes) : clean;
      try {
        options.onStdoutLine(capped);
      } catch {
        // Prevent callback errors from leaving timers or streams dangling.
      }
    };

    const pushLineChunk = (chunkText: string): void => {
      if (!options.onStdoutLine || chunkText.length === 0) {
        return;
      }

      let cursor = 0;
      while (cursor < chunkText.length) {
        const nlIndex = chunkText.indexOf('\n', cursor);
        if (nlIndex === -1) {
          const tail = chunkText.slice(cursor);
          if (!lineCapped) {
            const room = maxLineBytes - lineBuffer.length;
            if (room > 0) {
              lineBuffer += tail.slice(0, room);
            }
            if (tail.length > room) {
              lineCapped = true;
            }
          }
          break;
        }

        const segment = chunkText.slice(cursor, nlIndex);
        if (!lineCapped) {
          const room = maxLineBytes - lineBuffer.length;
          if (room > 0) {
            lineBuffer += segment.slice(0, room);
          }
        }
        emitLine(lineBuffer);
        lineBuffer = '';
        lineCapped = false;
        cursor = nlIndex + 1;
      }
    };

    const destroyStreams = (): void => {
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const finish = (found: boolean, code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearAllTimers();
      signalTarget.off('SIGINT', onSignal);
      signalTarget.off('SIGTERM', onSignal);

      if (lineBuffer.length > 0) {
        emitLine(lineBuffer);
        lineBuffer = '';
        lineCapped = false;
      }

      resolve({
        found,
        exitCode: code,
        signal,
        timedOut,
        stdoutTruncated,
        stderrTruncated,
        outputLimitExceeded,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        durationMs: Math.round(performance.now() - startedAt),
      });
    };

    const scheduleSettleDeadline = (delayMs: number): void => {
      if (settled) {
        return;
      }
      if (settleTimer !== undefined) {
        clearTimeout(settleTimer);
      }
      settleTimer = setTimeout(() => {
        destroyStreams();
        finish(true, exitCode, exitSignal);
      }, delayMs);
      settleTimer.unref();
    };

    const startTermination = (reason: 'timeout' | 'output_limit' | 'abort'): void => {
      if (terminationStarted || settled) {
        return;
      }
      terminationStarted = true;
      if (reason === 'timeout') {
        timedOut = true;
      }

      if (exited) {
        scheduleSettleDeadline(POST_EXIT_DRAIN_MS);
        return;
      }

      signalProcessGroup(child, 'SIGTERM', () => exited);

      escalationTimer = setTimeout(() => {
        if (!exited) {
          signalProcessGroup(child, 'SIGKILL', () => exited);
        }
        scheduleSettleDeadline(settleDeadlineMs);
      }, killGraceMs);
      escalationTimer.unref();
    };

    timeoutTimer = setTimeout(() => {
      startTermination('timeout');
    }, timeoutMs);

    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when child exits before reading all stdin.
      });
      child.stdin.end(options.stdin);
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.length === 0) {
        return;
      }
      const remaining = Math.max(0, maxOutputBytes - stdoutBytes);
      if (remaining > 0) {
        const slice = chunk.subarray(0, remaining);
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
        pushLineChunk(slice.toString('utf8'));
      }
      if (chunk.length > remaining) {
        stdoutTruncated = true;
        outputLimitExceeded = true;
        startTermination('output_limit');
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (chunk.length === 0) {
        return;
      }
      const remaining = Math.max(0, maxOutputBytes - stderrBytes);
      if (remaining > 0) {
        const slice = chunk.subarray(0, remaining);
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      }
      if (chunk.length > remaining) {
        stderrTruncated = true;
        outputLimitExceeded = true;
        startTermination('output_limit');
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      exited = true;
      if (stderrBytes < maxOutputBytes && err.message) {
        const msgBuf = Buffer.from(err.message, 'utf8');
        const remaining = Math.max(0, maxOutputBytes - stderrBytes);
        stderrChunks.push(msgBuf.subarray(0, remaining));
        stderrBytes += Math.min(msgBuf.length, remaining);
      }
      destroyStreams();
      finish(err.code !== 'ENOENT', null, null);
    });

    child.on('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      if (escalationTimer !== undefined) {
        clearTimeout(escalationTimer);
        escalationTimer = undefined;
      }
      // If termination was initiated (timeout/truncation/abort), do not wait indefinitely on
      // 'close' because grandchildren may hold inherited stdio pipes open.
      if (terminationStarted) {
        scheduleSettleDeadline(POST_EXIT_DRAIN_MS);
      }
    });

    child.on('close', (code, signal) => {
      exited = true;
      finish(true, code ?? exitCode, signal ?? exitSignal);
    });
  });
}
