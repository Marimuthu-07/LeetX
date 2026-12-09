import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { detectCppRuntime } from '../../src/languages/adapters/cpp.js';
import { createToolchainGate } from '../helpers/runner-test-helpers.js';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');

const { itWithToolchain: itWithCpp } = await createToolchainGate(
  'real g++/clang++ C++17 CLI integration test',
  async () => {
    const cpp = await detectCppRuntime();
    return {
      available: cpp.available,
      skipReason: cpp.notes ?? 'No C++17 compiler (g++ or clang++) found on PATH.',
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

describe('leetx test run CLI integration (C++17)', () => {
  itWithCpp('runs C++ tests via CLI (--json, stderr warning, pass/fail exit codes, and --all-langs matrix)', async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), 'leetx-cpp-cli-'));
    tempDirs.push(ws);

    expect((await runCli(['init', '--yes', '--lang', 'cpp'], ws)).exitCode).toBe(0);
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
          ['approach', '1', 'add', '--name', 'hashmap', '--lang', 'cpp', '--activate'],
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
      'cpp',
      'solution.cpp',
    );
    await writeFile(
      solutionPath,
      [
        '#include <unordered_map>',
        '#include <vector>',
        'using namespace std;',
        'class Solution {',
        'public:',
        '    vector<int> twoSum(vector<int>& nums, int target) {',
        '        unordered_map<int, int> seen;',
        '        for (int i = 0; i < static_cast<int>(nums.size()); i++) {',
        '            int diff = target - nums[i];',
        '            if (seen.count(diff)) return {seen[diff], i};',
        '            seen[nums[i]] = i;',
        '        }',
        '        return {};',
        '    }',
        '};',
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

    // Add unverified language (go) and verify --all-langs executes cpp and skips go cleanly
    expect(
      (await runCli(['approach', '1', 'add', '--name', 'hashmap', '--lang', 'go'], ws)).exitCode,
    ).toBe(0);

    const matrixRun = await runCli(['test', 'run', '1', '--all-langs'], ws);
    expect(matrixRun.exitCode).toBe(0);
    expect(matrixRun.stdout).toContain('cpp');
    expect(matrixRun.stdout).toContain('passing');
    expect(matrixRun.stdout).toContain('skipped: no runner');

    // Failing solution exits non-zero
    await writeFile(
      solutionPath,
      'class Solution { public: vector<int> twoSum(vector<int>& nums, int target) { return {0, 0}; } };\n',
      'utf8',
    );
    const failRun = await runCli(['test', 'run', '1', '-l', 'cpp'], ws);
    expect(failRun.exitCode).toBe(1);
    expect(failRun.stdout).toContain('Compiled in');
    expect(failRun.stdout).not.toContain('Compilation failed');
    expect(failRun.stdout).toContain('[FAIL]');
    expect(failRun.stdout).toContain('0/1 passed');

    // Add a second test case and trigger a compile error -> printed once, reports 2 cases not run
    expect(
      (await runCli(['test', 'add', '1', '--args', '[[3,2,4],6]', '--expected', '[1,2]'], ws))
        .exitCode,
    ).toBe(0);
    await writeFile(
      solutionPath,
      'class Solution { public: vector<int> twoSum(vector<int>& nums, int target) { return missing_cpp_sym; } };\n',
      'utf8',
    );
    const compileFailRun = await runCli(['test', 'run', '1', '-l', 'cpp'], ws);
    expect(compileFailRun.exitCode).toBe(1);
    expect(compileFailRun.stdout).toContain('Compilation failed');
    expect(compileFailRun.stdout).not.toContain('Compiled in');
    expect(compileFailRun.stdout.match(/solution\.cpp:1:\d+: error:/g)).toHaveLength(1);
    expect(compileFailRun.stdout).toContain('2 test cases not run.');
    expect(compileFailRun.stdout).toContain('0/2 passed');

    const compileFailJsonRun = await runCli(['test', 'run', '1', '-l', 'cpp', '--json'], ws);
    expect(compileFailJsonRun.exitCode).toBe(1);
    const compileFailJson = JSON.parse(compileFailJsonRun.stdout) as {
      passedCount: number;
      totalCount: number;
      results: Array<{ errorKind?: string }>;
    };
    expect(compileFailJson.passedCount).toBe(0);
    expect(compileFailJson.totalCount).toBe(2);
    expect(compileFailJson.results).toHaveLength(2);
    expect(compileFailJson.results.every((r) => r.errorKind === 'compile')).toBe(true);
  }, 45000);
});
