import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-test-sig-cli-'));
  tempDirs.push(dir);
  return dir;
}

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

describe('leetx test and signature CLI integration (non-TTY)', () => {
  it('supports signature set, test add/list/remove, and enforces safety/validation checks', async () => {
    const ws = await makeTempWorkspace();

    expect((await runCli(['init', '--yes', '--lang', 'java'], ws)).exitCode).toBe(0);
    expect(
      (
        await runCli(
          ['pick', '1', '--title', 'Two Sum', '--difficulty', 'easy', '--tags', 'array'],
          ws,
        )
      ).exitCode,
    ).toBe(0);

    // Adding test case without signature succeeds with a warning
    const preSigAdd = await runCli(
      ['test', 'add', '1', '--args', '[[2,7,11,15],9]', '--expected', '[0,1]'],
      ws,
    );
    expect(preSigAdd.exitCode).toBe(0);
    expect(preSigAdd.stdout).toContain('Warning:');
    expect(preSigAdd.stdout).toContain('ex-1');

    // Set signature with nested generics first
    const sigSet1 = await runCli(
      [
        'signature',
        'set',
        '1',
        '--method',
        'solveMap',
        '--params',
        'lookup:Map<String,List<Integer>>,target:int',
        '--returns',
        'List<List<Integer>>',
      ],
      ws,
    );
    expect(sigSet1.exitCode).toBe(0);

    // Overwriting signature without --yes in non-TTY must fail
    const sigOverwriteDenied = await runCli(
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
    );
    expect(sigOverwriteDenied.exitCode).toBe(1);

    // Overwriting signature with --yes succeeds and preserves other problem.json fields
    const sigOverwriteOk = await runCli(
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
        '--yes',
      ],
      ws,
    );
    expect(sigOverwriteOk.exitCode).toBe(0);

    // void without --mutates or any array/List parameter is rejected upfront (before overwrite prompt)
    const voidScalarOnly = await runCli(
      ['signature', 'set', '1', '--method', 'badVoid', '--params', 'n:int', '--returns', 'void'],
      ws,
    );
    expect(voidScalarOnly.exitCode).toBe(1);
    expect(voidScalarOnly.stderr).toContain('CONFIG_VALIDATION_ERROR');

    // void with --mutates pointing at a scalar is rejected upfront
    const voidMutatesScalar = await runCli(
      [
        'signature',
        'set',
        '1',
        '--method',
        'badMutates',
        '--params',
        'n:int,s:char[]',
        '--returns',
        'void',
        '--mutates',
        'n',
      ],
      ws,
    );
    expect(voidMutatesScalar.exitCode).toBe(1);
    expect(voidMutatesScalar.stderr).toContain('CONFIG_VALIDATION_ERROR');

    const showAfterSig = await runCli(['show', '1', '--json'], ws);
    const showJson = JSON.parse(showAfterSig.stdout) as {
      metadata: { title: string; tags: string[]; signature: { methodName: string } };
    };
    expect(showJson.metadata.title).toBe('Two Sum');
    expect(showJson.metadata.tags).toEqual(['array']);
    expect(showJson.metadata.signature.methodName).toBe('twoSum');

    // Wrong arg count against signature fails
    const badArgCount = await runCli(
      ['test', 'add', '1', '--args', '[[1,2]]', '--expected', '[0,1]'],
      ws,
    );
    expect(badArgCount.exitCode).toBe(1);

    // Wrong arg type, integer overflow, and wrong expected return type fail without writing
    const badArgType = await runCli(
      ['test', 'add', '1', '--args', '[["not-an-int"],9]', '--expected', '[0,1]'],
      ws,
    );
    expect(badArgType.exitCode).toBe(1);
    expect(badArgType.stderr).toContain('CONFIG_VALIDATION_ERROR');

    const badIntRange = await runCli(
      ['test', 'add', '1', '--args', '[[1,2],2147483648]', '--expected', '[0,1]'],
      ws,
    );
    expect(badIntRange.exitCode).toBe(1);
    expect(badIntRange.stderr).toContain('CONFIG_VALIDATION_ERROR');

    const badExpectedType = await runCli(
      ['test', 'add', '1', '--args', '[[1,2],3]', '--expected', '123'],
      ws,
    );
    expect(badExpectedType.exitCode).toBe(1);
    expect(badExpectedType.stderr).toContain('CONFIG_VALIDATION_ERROR');

    // Invalid JSON includes offending text in stderr
    const badJson = await runCli(
      ['test', 'add', '1', '--args', '{bad-json-input', '--expected', '[0,1]'],
      ws,
    );
    expect(badJson.exitCode).toBe(1);
    expect(badJson.stderr).toContain('{bad-json-input');

    // Add valid example & custom cases
    const ex2 = await runCli(
      [
        'test',
        'add',
        '1',
        '--args',
        '[[3,2,4],6]',
        '--expected',
        '[1,2]',
        '--name',
        'unsorted',
        '--suite',
        'examples',
        '--mode',
        'unordered_array',
      ],
      ws,
    );
    expect(ex2.exitCode).toBe(0);
    expect(ex2.stdout).toContain('ex-2');

    const cu1 = await runCli(
      ['test', 'add', '1', '--args', '[[3,3],6]', '--expected', '[0,1]', '--suite', 'custom'],
      ws,
    );
    expect(cu1.exitCode).toBe(0);
    expect(cu1.stdout).toContain('cu-1');

    // test remove requires confirmation (--yes in non-TTY) and errors on nonexistent case
    const removeDenied = await runCli(['test', 'remove', '1', '--case', 'ex-2'], ws);
    expect(removeDenied.exitCode).toBe(1);

    const removeMissing = await runCli(
      ['test', 'remove', '1', '--case', 'ex-404', '--yes'],
      ws,
    );
    expect(removeMissing.exitCode).toBe(1);

    const removeOk = await runCli(['test', 'remove', '1', '--case', 'ex-2', '--yes'], ws);
    expect(removeOk.exitCode).toBe(0);

    // Next added example gets ex-3, never reusing ex-2
    const ex3 = await runCli(
      ['test', 'add', '1', '--args', '[[1,4],5]', '--expected', '[0,1]'],
      ws,
    );
    expect(ex3.exitCode).toBe(0);
    expect(ex3.stdout).toContain('ex-3');

    const listRes = await runCli(['test', 'list', '1', '--json'], ws);
    expect(listRes.exitCode).toBe(0);
    const listJson = JSON.parse(listRes.stdout) as {
      examples: Array<{ id: string }>;
      custom: Array<{ id: string }>;
    };
    expect(listJson.examples.map((c) => c.id)).toEqual(['ex-1', 'ex-3']);
    expect(listJson.custom.map((c) => c.id)).toEqual(['cu-1']);

    // Step 7: Signature-aware starter, compare, and skipped matrix run for unverified languages (works with or without javac/python3/g++)
    const addGoApproach = await runCli(
      [
        'approach',
        '1',
        'add',
        '--name',
        'hashmap',
        '--lang',
        'go',
        '--time',
        'O(n)',
        '--space',
        'O(n)',
      ],
      ws,
    );
    expect(addGoApproach.exitCode).toBe(0);

    const compareJsonRes = await runCli(['compare', '1', '--json'], ws);
    expect(compareJsonRes.exitCode).toBe(0);
    const compareJson = JSON.parse(compareJsonRes.stdout) as {
      approaches: Array<{ name: string; complexity?: { time: string; space: string } }>;
    };
    expect(compareJson.approaches).toHaveLength(1);
    expect(compareJson.approaches[0]?.complexity).toEqual({ time: 'O(n)', space: 'O(n)' });

    const compareTextRes = await runCli(['compare', '1'], ws);
    expect(compareTextRes.exitCode).toBe(0);
    expect(compareTextRes.stdout).toContain('hashmap');
    expect(compareTextRes.stdout).toContain('O(n) / O(n)');

    // Running --all-approaches when only go (unverified runner) is added exits 0 and prints "skipped: no runner"
    const matrixRes = await runCli(['test', 'run', '1', '--all-approaches'], ws);
    expect(matrixRes.exitCode).toBe(0);
    expect(matrixRes.stdout).toContain('skipped: no runner');

    // --timeout validation: 50, "abc", 120001 rejected; 100 accepted (fast, no compiler/runtime needed)
    for (const badTimeout of ['50', '99', '120001', '12.5', 'abc']) {
      const badTimeoutRes = await runCli(
        ['test', 'run', '1', '--timeout', badTimeout],
        ws,
      );
      expect(badTimeoutRes.exitCode).toBe(1);
      expect(badTimeoutRes.stderr).toContain('CONFIG_VALIDATION_ERROR');
    }

    const validTimeoutRes = await runCli(
      ['test', 'run', '1', '--all-approaches', '--timeout', '100'],
      ws,
    );
    expect(validTimeoutRes.exitCode).toBe(0);
    expect(validTimeoutRes.stdout).toContain('skipped: no runner');
  }, 30000);
});
