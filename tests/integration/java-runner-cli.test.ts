import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createToolchainGate } from '../helpers/runner-test-helpers.js';
import { resolveExecutable } from '../../src/utils/process.js';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');

const { itWithToolchain: itWithJavac } = await createToolchainGate(
  'real javac/java CLI integration test',
  async () => ({
    available: Boolean((await resolveExecutable('java')) && (await resolveExecutable('javac'))),
    skipReason: 'java and javac are not both on PATH.',
  }),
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

describe('leetx test run CLI integration (Java)', () => {
  itWithJavac('runs Java tests via CLI (--json, stderr warning, pass and fail exit codes)', async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), 'leetx-java-cli-'));
    tempDirs.push(ws);

    expect((await runCli(['init', '--yes', '--lang', 'java'], ws)).exitCode).toBe(0);
    expect((await runCli(['pick', '1', '--title', 'Two Sum', '--difficulty', 'easy'], ws)).exitCode).toBe(0);
    expect(
      (
        await runCli(
          ['approach', '1', 'add', '--name', 'hashmap', '--lang', 'java', '--activate'],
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
      'java',
      'Solution.java',
    );
    await writeFile(
      solutionPath,
      [
        'import java.util.*;',
        'class Solution {',
        '    public int[] twoSum(int[] nums, int target) {',
        '        Map<Integer, Integer> seen = new HashMap<>();',
        '        for (int i = 0; i < nums.length; i++) {',
        '            int comp = target - nums[i];',
        '            if (seen.containsKey(comp)) return new int[] { seen.get(comp), i };',
        '            seen.put(nums[i], i);',
        '        }',
        '        return new int[0];',
        '    }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    // No signature yet -> clear error telling user to run leetx signature set
    await runCli(['test', 'add', '1', '--args', '[[2,7,11,15],9]', '--expected', '[0,1]'], ws);
    const noSigRun = await runCli(['test', 'run', '1'], ws);
    expect(noSigRun.exitCode).toBe(1);
    expect(noSigRun.stderr).toContain('leetx signature set');

    // Configure signature and add another case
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

    // Run passing test with --json: warning goes to stderr, clean JSON on stdout
    const passRun = await runCli(['test', 'run', '1', '--json'], ws);
    expect(passRun.exitCode).toBe(0);
    expect(passRun.stderr).toContain('Warning:');
    const passJson = JSON.parse(passRun.stdout) as { passedCount: number; totalCount: number };
    expect(passJson.passedCount).toBe(1);
    expect(passJson.totalCount).toBe(1);

    // Make solution fail -> test run exits non-zero (1)
    await writeFile(
      solutionPath,
      'class Solution { public int[] twoSum(int[] nums, int target) { return new int[] {0, 0}; } }\n',
      'utf8',
    );
    const failRun = await runCli(['test', 'run', '1'], ws);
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
      'class Solution {\n    public int[] twoSum(int[] nums, int target) {\n        return missingVar;\n    }\n}\n',
      'utf8',
    );
    const compileFailRun = await runCli(['test', 'run', '1'], ws);
    expect(compileFailRun.exitCode).toBe(1);
    expect(compileFailRun.stdout).toContain('Compilation failed');
    expect(compileFailRun.stdout).not.toContain('Compiled in');
    expect(compileFailRun.stdout.match(/Solution\.java:3: error:/g)).toHaveLength(1);
    expect(compileFailRun.stdout).toContain('2 test cases not run.');
    expect(compileFailRun.stdout).toContain('0/2 passed');

    const compileFailJsonRun = await runCli(['test', 'run', '1', '--json'], ws);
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
  }, 30000);
});
