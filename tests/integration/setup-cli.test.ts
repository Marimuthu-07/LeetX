import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { pathExists } from '../../src/storage/atomic-fs.js';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');

const tempDirs: string[] = [];

async function runCli(
  args: readonly string[],
  cwd: string,
  stdinText?: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  if (stdinText !== undefined) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
        cwd,
        env: { ...process.env, NO_COLOR: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('close', (code) => {
        resolve({ stdout, stderr, exitCode: code ?? 1 });
      });
      child.stdin.write(stdinText);
      child.stdin.end();
    });
  }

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

const MADE_UP_PASTE = `
42. Weighted Beacon Grid
Medium
Tags: matrix, dp

Find the minimum path sum across a beacon grid. Return pairs in any order if tied.

Example 1:
Input: grid = [[1,3],[2,4]]
Output: [1,4]

Example 2:
Input: grid = [[2,2],[1,5]]
Output: [2,5]

class Solution {
    public int[] tracePath(int[][] grid) {
        
    }
}
`;

describe('leetx setup CLI integration (non-TTY)', () => {
  it('supports stdin and --from-file setup, enforces confirmation, keeps existing examples, and rejects invalid pastes', async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), 'leetx-setup-cli-'));
    tempDirs.push(ws);

    expect((await runCli(['init', '--yes', '--lang', 'java'], ws)).exitCode).toBe(0);

    // 1. Invalid paste (missing Output) fails cleanly and creates nothing
    const badRes = await runCli(
      ['setup', '42', '--yes'],
      ws,
      '42. Bad Paste\nEasy\nExample 1:\nInput: x = 1\nclass Solution { public int f(int x) {} }\n',
    );
    expect(badRes.exitCode).toBe(1);
    expect(badRes.stderr).toContain('Output');
    expect(await pathExists(path.join(ws, 'problems', '0042-bad-paste'))).toBe(false);

    // 2. Design problem fails cleanly and writes nothing
    const designRes = await runCli(
      ['setup', '146', '--yes'],
      ws,
      '146. Box Cache\nMedium\nExample 1:\nInput: x = 1\nOutput: 1\nclass BoxCache { public int get(int k) {} }\n',
    );
    expect(designRes.exitCode).toBe(1);
    expect(designRes.stderr).toContain('UNSUPPORTED_SIGNATURE_TYPE');
    expect(await pathExists(path.join(ws, 'problems', '0146-box-cache'))).toBe(false);

    // 3. Piped stdin without --yes prints preview, suggests unordered_array, cancels without writing
    const cancelledRes = await runCli(['setup', '42'], ws, MADE_UP_PASTE);
    expect(cancelledRes.exitCode).toBe(1);
    expect(cancelledRes.stdout).toContain('Parsed setup for #42 Weighted Beacon Grid (medium)');
    expect(cancelledRes.stdout).toContain('any order');
    expect(cancelledRes.stdout).toContain('Setup cancelled. No files were written.');
    expect(await pathExists(path.join(ws, 'problems', '0042-weighted-beacon-grid'))).toBe(false);

    // 4. --from-file with --mode unordered_array and --yes creates problem, signature, and examples
    const pasteFile = path.join(ws, 'paste.txt');
    await writeFile(pasteFile, MADE_UP_PASTE, 'utf8');
    const createRes = await runCli(
      ['setup', '42', '--from-file', pasteFile, '--mode', 'unordered_array', '--yes'],
      ws,
    );
    expect(createRes.exitCode).toBe(0);
    expect(createRes.stdout).toContain('Created problem #42: Weighted Beacon Grid');

    const showRes = await runCli(['show', '42', '--json'], ws);
    expect(showRes.exitCode).toBe(0);
    const showJson = JSON.parse(showRes.stdout) as {
      metadata: {
        title: string;
        difficulty: string;
        signature: { methodName: string; returnType: string };
      };
    };
    expect(showJson.metadata.title).toBe('Weighted Beacon Grid');
    expect(showJson.metadata.difficulty).toBe('medium');
    expect(showJson.metadata.signature.methodName).toBe('tracePath');
    expect(showJson.metadata.signature.returnType).toBe('int[]');

    const listCases1 = await runCli(['test', 'list', '42', '--json'], ws);
    const listJson1 = JSON.parse(listCases1.stdout) as {
      examples: Array<{ id: string; comparisonMode: string; expected: unknown }>;
    };
    expect(listJson1.examples).toHaveLength(2);
    expect(listJson1.examples.every((c) => c.comparisonMode === 'unordered_array')).toBe(true);

    // 5. Existing notes/README/approaches/custom tests survive re-setup; examples kept unless --replace-examples
    const problemDir = path.join(ws, 'problems', '0042-weighted-beacon-grid');
    await writeFile(path.join(problemDir, 'notes.md'), '# Keep my notes\n', 'utf8');
    await writeFile(path.join(problemDir, 'README.md'), '# Keep my README\n', 'utf8');
    expect(
      (await runCli(['approach', '42', 'add', '--name', 'dp', '--lang', 'java'], ws)).exitCode,
    ).toBe(0);
    const solPath = path.join(problemDir, 'approaches', 'dp', 'java', 'Solution.java');
    const customSol = 'class Solution { public int[] tracePath(int[][] grid) { return new int[]{0}; } }\n';
    await writeFile(solPath, customSol, 'utf8');

    const updatedPaste = MADE_UP_PASTE.replace('Output: [1,4]', 'Output: [9,9]').replace(
      'Output: [2,5]',
      'Output: [8,8]',
    );
    await writeFile(pasteFile, updatedPaste, 'utf8');

    const keepRes = await runCli(['setup', '42', '--from-file', pasteFile, '--yes'], ws);
    expect(keepRes.exitCode).toBe(0);
    expect(keepRes.stdout).toContain('kept 2 existing example(s)');

    const listCases2 = await runCli(['test', 'list', '42', '--json'], ws);
    const listJson2 = JSON.parse(listCases2.stdout) as {
      examples: Array<{ id: string; expected: unknown }>;
    };
    expect(listJson2.examples.map((c) => c.expected)).toEqual([[1, 4], [2, 5]]);

    // Replace with explicit --replace-examples --yes
    const replaceRes = await runCli(
      ['setup', '42', '--from-file', pasteFile, '--replace-examples', '--yes'],
      ws,
    );
    expect(replaceRes.exitCode).toBe(0);
    expect(replaceRes.stdout).toContain('replaced with 2 example(s)');

    const listCases3 = await runCli(['test', 'list', '42', '--json'], ws);
    const listJson3 = JSON.parse(listCases3.stdout) as {
      examples: Array<{ id: string; expected: unknown }>;
    };
    expect(listJson3.examples.map((c) => c.id)).toEqual(['ex-3', 'ex-4']);
    expect(listJson3.examples.map((c) => c.expected)).toEqual([[9, 9], [8, 8]]);

    expect(await readFile(path.join(problemDir, 'notes.md'), 'utf8')).toBe('# Keep my notes\n');
    expect(await readFile(path.join(problemDir, 'README.md'), 'utf8')).toBe('# Keep my README\n');
    expect(await readFile(solPath, 'utf8')).toBe(customSol);

    // 6. void in-place method with --mutates via --from-file
    const voidFile = path.join(ws, 'void-paste.txt');
    await writeFile(
      voidFile,
      `
55. Reverse Two Buffers
Easy

Reverse dst in-place.

Example 1:
Input: src = [1, 2], dst = [3, 4]
Output: [4, 3]

class Solution {
    public void flipSecond(int[] src, int[] dst) {
    }
}
`,
      'utf8',
    );
    const voidRes = await runCli(
      ['setup', '55', '--from-file', voidFile, '--mutates', 'dst', '--yes'],
      ws,
    );
    expect(voidRes.exitCode).toBe(0);
    const showVoid = JSON.parse((await runCli(['show', '55', '--json'], ws)).stdout) as {
      metadata: { signature: { returnType: string; mutates?: string } };
    };
    expect(showVoid.metadata.signature.returnType).toBe('void');
    expect(showVoid.metadata.signature.mutates).toBe('dst');
  }, 30000);
});
