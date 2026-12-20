import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pathExists } from '../../src/storage/atomic-fs.js';
import {
  ExecutionEngine,
  resetUnsandboxedWarningForTests,
  UNSANDBOXED_EXECUTION_WARNING,
} from '../../src/testing/engine.js';
import {
  rewriteTempPaths,
  stripHarnessProtocolLines,
  validateTestTimeoutMs,
} from '../../src/testing/test-runner.js';
import { runProcess, type SignalTarget } from '../../src/utils/process.js';

const tempPaths: string[] = [];

async function makeTempDir(prefix = 'leetx-engine-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempPaths.push(dir);
  return dir;
}

async function isZombieOnLinux(pid: number): Promise<boolean> {
  if (process.platform !== 'linux') {
    return false;
  }
  try {
    const statText = await readFile(`/proc/${pid}/stat`, 'utf8');
    const closeParen = statText.lastIndexOf(')');
    if (closeParen === -1) {
      return false;
    }
    const state = statText.slice(closeParen + 1).trimStart()[0];
    return state === 'Z' || state === 'X';
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    return err.code === 'ENOENT';
  }
}

async function pollForPidExit(pid: number, deadlineMs = 2000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      if (await isZombieOnLinux(pid)) {
        return;
      }
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'ESRCH') {
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Process ${pid} did not exit (ESRCH) within ${deadlineMs}ms`);
}

afterEach(async () => {
  resetUnsandboxedWarningForTests();
  await Promise.all(tempPaths.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});

const itPosix = process.platform === 'win32' ? it.skip : it;

describe('runProcess hardening', () => {
  it('passes stdin, streams line-buffered stdout with line cap before resolving', async () => {
    const streamedLines: string[] = [];
    const script = [
      "const fs = require('node:fs');",
      "const input = fs.readFileSync(0, 'utf8').trim();",
      "process.stdout.write('first-');",
      "process.stdout.write('line\\r\\n');",
      "process.stdout.write('x'.repeat(120) + '\\n');",
      "process.stdout.write('tail:' + input);",
    ].join('');

    const result = await runProcess(process.execPath, ['-e', script], {
      stdin: 'hello-stdin',
      maxLineBytes: 32,
      onStdoutLine: (line) => streamedLines.push(line),
    });

    expect(result.found).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.outputLimitExceeded).toBe(false);
    expect(streamedLines).toEqual([
      'first-line',
      'x'.repeat(32),
      'tail:hello-stdin',
    ]);
  });

  it('escalates to SIGKILL when a child ignores SIGTERM on timeout', async () => {
    const script = [
      "process.on('SIGTERM', () => {});",
      "process.stdout.write('READY\\n');",
      'setInterval(() => {}, 60000);',
    ].join('');

    const lines: string[] = [];
    const result = await runProcess(process.execPath, ['-e', script], {
      timeoutMs: 400,
      killGraceMs: 80,
      settleDeadlineMs: 150,
      onStdoutLine: (line) => lines.push(line),
    });

    expect(result.timedOut).toBe(true);
    expect(result.signal).toBe('SIGKILL');
    expect(lines).toContain('READY');
    expect(result.durationMs).toBeLessThan(5000);
  });

  it('terminates on stdout and stderr overflow and reports truncation flags', async () => {
    const stdoutFloodScript = 'while (true) { process.stdout.write("A".repeat(4096)); }';
    const outRes = await runProcess(process.execPath, ['-e', stdoutFloodScript], {
      timeoutMs: 5000,
      maxOutputBytes: 128,
      killGraceMs: 60,
      settleDeadlineMs: 150,
    });

    expect(outRes.stdoutTruncated).toBe(true);
    expect(outRes.stderrTruncated).toBe(false);
    expect(outRes.outputLimitExceeded).toBe(true);
    expect(Buffer.byteLength(outRes.stdout, 'utf8')).toBeLessThanOrEqual(128);

    const stderrFloodScript = 'while (true) { process.stderr.write("E".repeat(4096)); }';
    const errRes = await runProcess(process.execPath, ['-e', stderrFloodScript], {
      timeoutMs: 5000,
      maxOutputBytes: 96,
      killGraceMs: 60,
      settleDeadlineMs: 150,
    });

    expect(errRes.stderrTruncated).toBe(true);
    expect(errRes.stdoutTruncated).toBe(false);
    expect(errRes.outputLimitExceeded).toBe(true);
    expect(Buffer.byteLength(errRes.stderr, 'utf8')).toBeLessThanOrEqual(96);
  });

  itPosix(
    'kills the entire POSIX process group on timeout even when a grandchild holds stdout open (skipped on win32)',
    async () => {
      const dir = await makeTempDir();
      const pidFile = path.join(dir, 'grandchild.pid');

      const script = [
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: ['ignore', 'inherit', 'inherit'] });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        "process.stdout.write('SPAWNED\\n');",
        'setInterval(() => {}, 60000);',
      ].join('');

      let sawSpawned = false;
      const res = await runProcess(process.execPath, ['-e', script], {
        timeoutMs: 250,
        killGraceMs: 80,
        settleDeadlineMs: 150,
        onStdoutLine: (line) => {
          if (line === 'SPAWNED') {
            sawSpawned = true;
          }
        },
      });

      expect(res.timedOut).toBe(true);
      expect(sawSpawned).toBe(true);

      const gpid = Number((await readFile(pidFile, 'utf8')).trim());
      expect(Number.isInteger(gpid) && gpid > 0).toBe(true);
      await pollForPidExit(gpid, 2000);
    },
  );
});

describe('ExecutionEngine (node guinea-pig)', () => {
  it('executes in an isolated 0700 temp dir with src/build/work, emits one-time warning, and cleans up on success', async () => {
    const sourceRoot = await makeTempDir('leetx-src-');
    const solutionPath = path.join(sourceRoot, 'solution.mjs');
    const solutionCode = [
      "import fs from 'node:fs';",
      "const data = JSON.parse(fs.readFileSync(0, 'utf8'));",
      "console.log(JSON.stringify({ sum: data.a + data.b, cwd: process.cwd() }));",
    ].join('\n');
    await writeFile(solutionPath, solutionCode, 'utf8');

    const warnings: string[] = [];
    const engine = new ExecutionEngine();
    let observedTempDir = '';
    let observedMode = 0;

    const outcome = await engine.runInTempWorkspace(
      {
        sourceFilePath: solutionPath,
        sourceCode: solutionCode,
        onWarning: (msg) => warnings.push(msg),
      },
      async (ws) => {
        observedTempDir = ws.tempDir;
        if (process.platform !== 'win32') {
          observedMode = (await stat(ws.tempDir)).mode & 0o777;
        }
        expect(ws.copiedSolutionPath).toBe(path.join(ws.srcDir, 'solution.mjs'));
        expect(await pathExists(ws.buildDir)).toBe(true);
        expect(await pathExists(ws.workDir)).toBe(true);

        const proc = await ws.exec(process.execPath, [ws.copiedSolutionPath], {
          stdin: JSON.stringify({ a: 2, b: 3 }),
        });
        const parsed = JSON.parse(proc.stdout.trim()) as { sum: number; cwd: string };
        expect(parsed.sum).toBe(5);
        expect(parsed.cwd).toBe(ws.workDir);
        expect(ws.workDir).not.toContain(sourceRoot);
        return { ok: proc.exitCode === 0, result: proc };
      },
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.preservedTempDir).toBeUndefined();
    expect(await pathExists(observedTempDir)).toBe(false);
    if (process.platform !== 'win32') {
      expect(observedMode).toBe(0o700);
    }

    // Second run does not emit duplicate warning
    await engine.runInTempWorkspace(
      {
        sourceFilePath: solutionPath,
        sourceCode: solutionCode,
        onWarning: (msg) => warnings.push(msg),
      },
      async () => ({ ok: true, result: null }),
    );
    expect(warnings).toEqual([UNSANDBOXED_EXECUTION_WARNING]);
  });

  it('cleans up on failure by default, preserves when keepTempOnFailure=true, and cleans up on thrown errors', async () => {
    const sourceRoot = await makeTempDir('leetx-src-');
    const solutionPath = path.join(sourceRoot, 'fail.mjs');
    const failCode = "console.error('boom'); process.exit(2);\n";
    await writeFile(solutionPath, failCode, 'utf8');

    const engine = new ExecutionEngine();
    let tempDirDefault = '';

    const failDefault = await engine.runInTempWorkspace(
      { sourceFilePath: solutionPath, sourceCode: failCode, onWarning: () => {} },
      async (ws) => {
        tempDirDefault = ws.tempDir;
        const proc = await ws.exec(process.execPath, [ws.copiedSolutionPath]);
        return { ok: proc.exitCode === 0, result: proc };
      },
    );
    expect(failDefault.ok).toBe(false);
    expect(failDefault.result.exitCode).toBe(2);
    expect(failDefault.preservedTempDir).toBeUndefined();
    expect(await pathExists(tempDirDefault)).toBe(false);

    // keepTempOnFailure: true preserves temp dir on failure
    const failKeep = await engine.runInTempWorkspace(
      { sourceFilePath: solutionPath, sourceCode: failCode, keepTempOnFailure: true, onWarning: () => {} },
      async (ws) => {
        const proc = await ws.exec(process.execPath, [ws.copiedSolutionPath]);
        return { ok: proc.exitCode === 0, result: proc };
      },
    );
    expect(failKeep.ok).toBe(false);
    expect(failKeep.preservedTempDir).toBeDefined();
    tempPaths.push(failKeep.preservedTempDir!);
    expect(await pathExists(failKeep.preservedTempDir!)).toBe(true);
    expect(await pathExists(path.join(failKeep.preservedTempDir!, 'src', 'fail.mjs'))).toBe(true);

    // Thrown error still cleans up temp dir (even when keepTempOnFailure=true)
    let tempDirThrown = '';
    await expect(
      engine.runInTempWorkspace(
        { sourceFilePath: solutionPath, sourceCode: failCode, keepTempOnFailure: true, onWarning: () => {} },
        async (ws) => {
          tempDirThrown = ws.tempDir;
          throw new Error('unexpected runner crash');
        },
      ),
    ).rejects.toThrow('unexpected runner crash');
    expect(await pathExists(tempDirThrown)).toBe(false);
  });

  it('registers SIGINT/SIGTERM handlers during active runs, kills active child + removes temp dir on signal, and deregisters in finally', async () => {
    const sourceRoot = await makeTempDir('leetx-src-');
    const solutionPath = path.join(sourceRoot, 'wait.mjs');
    const waitCode = "process.stdout.write('WAITING\\n'); setInterval(() => {}, 60000);\n";
    await writeFile(solutionPath, waitCode, 'utf8');

    const emitter = new EventEmitter();
    const signalTarget: SignalTarget = {
      on: (ev, fn) => emitter.on(ev, fn),
      off: (ev, fn) => emitter.off(ev, fn),
    };
    const onSpy = vi.spyOn(signalTarget, 'on');
    const offSpy = vi.spyOn(signalTarget, 'off');

    const engine = new ExecutionEngine();
    let observedTempDir = '';

    const outcome = await engine.runInTempWorkspace(
      {
        sourceFilePath: solutionPath,
        sourceCode: waitCode,
        signalTarget,
        onWarning: () => {},
      },
      async (ws) => {
        observedTempDir = ws.tempDir;
        const proc = await ws.exec(process.execPath, [ws.copiedSolutionPath], {
          timeoutMs: 5000,
          killGraceMs: 80,
          settleDeadlineMs: 150,
          onStdoutLine: (line) => {
            if (line === 'WAITING') {
              emitter.emit('SIGINT');
            }
          },
        });
        return { ok: false, result: proc };
      },
    );

    expect(outcome.preservedTempDir).toBeUndefined();
    expect(await pathExists(observedTempDir)).toBe(false);
    expect(onSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
    expect(onSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
    expect(offSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
    expect(offSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
    expect(emitter.listenerCount('SIGINT')).toBe(0);
    expect(emitter.listenerCount('SIGTERM')).toBe(0);
  });

  it('validates timeout bounds and strips only matching-nonce harness protocol lines', () => {
    expect(validateTestTimeoutMs(100)).toBe(100);
    expect(() => validateTestTimeoutMs(50)).toThrow(/100/);
    expect(() => validateTestTimeoutMs(120001)).toThrow(/120000/);
    expect(() => validateTestTimeoutMs(Number.NaN)).toThrow();

    const runNonce = 'aa11bb22cc33dd44';
    const otherNonce = 'ff99ee88dd77cc66';
    const rawStdout = [
      `@@LEETX_${runNonce}_START@@{"caseId":"ex-1"}`,
      'normal user stdout',
      `@@LEETX_${otherNonce}_RESULT@@{"fromUser":true}`,
      `@@LEETX_${runNonce}_RESULT@@{"ok":true}`,
      '',
    ].join('\n');

    expect(stripHarnessProtocolLines(rawStdout, runNonce)).toBe(
      `normal user stdout\n@@LEETX_${otherNonce}_RESULT@@{"fromUser":true}\n`,
    );

    expect(
      rewriteTempPaths(
        '/tmp/leetx-run-abc/src/solution.cpp:1:77: error: undeclared\nIn /tmp/leetx-run-abc/src/leetx_harness.cpp:20',
        {
          copiedSolutionPath: '/tmp/leetx-run-abc/src/solution.cpp',
          srcDir: '/tmp/leetx-run-abc/src',
          tempDir: '/tmp/leetx-run-abc',
        },
        'solution.cpp',
      ),
    ).toBe('solution.cpp:1:77: error: undeclared\nIn leetx_harness.cpp:20');
  });
});
