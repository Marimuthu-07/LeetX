import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createToolchainGate } from '../helpers/runner-test-helpers.js';
import { detectPythonRuntime } from '../../src/languages/adapters/python.js';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');

const { itWithToolchain: itWithPython } = await createToolchainGate(
  'real python3 CLI integration test',
  async () => {
    const py = await detectPythonRuntime();
    return {
      available: py.available,
      skipReason: py.notes ?? 'Python >= 3.8 not found on PATH.',
    };
  },
);
const tempDirs: string[] = [];

async function runCli(
  args: readonly string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_ENTRY, ...args], {
      cwd,
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
      exitCode: typeof err.code === 'number' ? err.code : 1,
    };
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('leetx test run CLI integration (Python 3)', () => {
  itWithPython('runs Python tests via CLI (--json, stderr warning, pass/fail exit codes, and --all-langs matrix)', async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), 'leetx-py-cli-'));
    tempDirs.push(ws);

    expect((await runCli(['init', '--yes', '--lang', 'python3'], ws)).exitCode).toBe(0);
    expect((await runCli(['pick', '1', '--title', 'Two Sum', '--difficulty', 'easy'], ws)).exitCode).toBe(0);
    expect(
      (
        await runCli(
          [
            'signature',
            'set',
            '1',
            '--method',
            'twoSum',
            '--params',
            'nums:int[],target:int',
            '--returns',
            'int[]',
          ],
          ws,
        )
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await runCli(
          ['test', 'add', '1', '--args', '[[2,7,11,15],9]', '--expected', '[0,1]'],
          ws,
        )
      ).exitCode,
    ).toBe(0);

    expect(
      (
        await runCli(
          ['approach', '1', 'add', '--name', 'hashmap', '--lang', 'python3', '--activate'],
          ws,
        )
      ).exitCode,
    ).toBe(0);

    const solutionPath = path.join(
      ws,
      'problems',
      '0001-two-sum',
      'approaches',
      'hashmap',
      'python3',
      'solution.py',
    );
    await writeFile(
      solutionPath,
      [
        'from typing import List',
        'class Solution:',
        '    def twoSum(self, nums: List[int], target: int) -> List[int]:',
        '        seen = {}',
        '        for i, n in enumerate(nums):',
        '            comp = target - n',
        '            if comp in seen:',
        '                return [seen[comp], i]',
        '            seen[n] = i',
        '        return []',
        '',
      ].join('\n'),
      'utf8',
    );

    const passRun = await runCli(['test', 'run', '1', '--timeout', '5000', '--json'], ws);
    expect(passRun.exitCode).toBe(0);
    expect(passRun.stderr).toContain('Warning:');
    const passJson = JSON.parse(passRun.stdout) as { passedCount: number; totalCount: number };
    expect(passJson.passedCount).toBe(1);
    expect(passJson.totalCount).toBe(1);

    // Add an unverified language (go) and verify --all-langs runs python3 and skips go cleanly
    expect(
      (
        await runCli(
          ['approach', '1', 'add', '--name', 'hashmap', '--lang', 'go'],
          ws,
        )
      ).exitCode,
    ).toBe(0);

    const matrixRun = await runCli(['test', 'run', '1', '--all-langs'], ws);
    expect(matrixRun.exitCode).toBe(0);
    expect(matrixRun.stdout).toContain('python3');
    expect(matrixRun.stdout).toContain('passing');
    expect(matrixRun.stdout).toContain('skipped: no runner');

    // Failing solution exits non-zero
    await writeFile(
      solutionPath,
      'class Solution:\n    def twoSum(self, nums, target):\n        return [0, 0]\n',
      'utf8',
    );
    const failRun = await runCli(['test', 'run', '1', '-l', 'python3'], ws);
    expect(failRun.exitCode).toBe(1);
    expect(failRun.stdout).toContain('[FAIL]');
    expect(failRun.stdout).toContain('0/1 passed');

    // Add a second test case and trigger a syntax error -> printed once, reports 2 cases not run
    expect(
      (await runCli(['test', 'add', '1', '--args', '[[3,2,4],6]', '--expected', '[1,2]'], ws))
        .exitCode,
    ).toBe(0);
    await writeFile(
      solutionPath,
      'class Solution:\n    def twoSum(self, nums, target):\n        return (\n',
      'utf8',
    );
    const syntaxFailRun = await runCli(['test', 'run', '1', '-l', 'python3'], ws);
    expect(syntaxFailRun.exitCode).toBe(1);
    expect(syntaxFailRun.stdout).toContain('Compilation failed');
    expect(syntaxFailRun.stdout).not.toContain('Compiled in');
    expect(syntaxFailRun.stdout.match(/SyntaxError/g)).toHaveLength(1);
    expect(syntaxFailRun.stdout).toContain('2 test cases not run.');
    expect(syntaxFailRun.stdout).toContain('0/2 passed');

    const syntaxFailJsonRun = await runCli(['test', 'run', '1', '-l', 'python3', '--json'], ws);
    expect(syntaxFailJsonRun.exitCode).toBe(1);
    const syntaxFailJson = JSON.parse(syntaxFailJsonRun.stdout) as {
      passedCount: number;
      totalCount: number;
      results: Array<{ errorKind?: string }>;
    };
    expect(syntaxFailJson.passedCount).toBe(0);
    expect(syntaxFailJson.totalCount).toBe(2);
    expect(syntaxFailJson.results).toHaveLength(2);
    expect(syntaxFailJson.results.every((r) => r.errorKind === 'compile')).toBe(true);
  }, 30000);
});
