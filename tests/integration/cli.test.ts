import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-cli-int-'));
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

describe('leetx CLI integration (built dist/cli/index.js)', () => {
  it('executes init, config, doctor, pick, and list end-to-end', async () => {
    const ws = await makeTempWorkspace();

    const initRes = await runCli(['init', '--yes', '--name', 'SandboxWS', '--lang', 'python3'], ws);
    expect(initRes.exitCode).toBe(0);
    expect(initRes.stdout).toContain('Initialized LeetX workspace');

    // Re-running init without --force must fail cleanly
    const reInitRes = await runCli(['init', '--yes'], ws);
    expect(reInitRes.exitCode).toBe(1);

    // Config set/get/list
    const setRes = await runCli(['config', 'set', 'defaultLanguage', 'cpp'], ws);
    expect(setRes.exitCode).toBe(0);

    const getRes = await runCli(['config', 'get', 'defaultLanguage'], ws);
    expect(getRes.exitCode).toBe(0);
    expect(getRes.stdout.trim()).toBe('cpp');

    // Doctor
    const doctorRes = await runCli(['doctor', '--json'], ws);
    expect(doctorRes.exitCode).toBe(0);
    const doctorJson = JSON.parse(doctorRes.stdout) as { hasErrors: boolean; checks: unknown[] };
    expect(doctorJson.hasErrors).toBe(false);
    expect(doctorJson.checks.length).toBeGreaterThan(0);

    // Pick problems
    const pick1 = await runCli(
      ['pick', '1', '--title', 'Two Sum', '--difficulty', 'easy', '--tags', 'array,hash-table'],
      ws,
    );
    expect(pick1.exitCode).toBe(0);

    const notesPath = path.join(ws, 'problems', '0001-two-sum', 'notes.md');
    await writeFile(notesPath, 'My personal notes', 'utf8');

    const pick704 = await runCli(
      ['pick', '704', '--title', 'Binary Search', '--difficulty', 'easy', '--tags', 'binary-search'],
      ws,
    );
    expect(pick704.exitCode).toBe(0);

    // Re-pick 1 and verify notes are preserved
    const rePick1 = await runCli(['pick', '1'], ws);
    expect(rePick1.exitCode).toBe(0);
    expect(rePick1.stdout).toContain('Selected existing problem #1');
    expect(await readFile(notesPath, 'utf8')).toBe('My personal notes');

    // List
    const listRes = await runCli(['list', '--json'], ws);
    expect(listRes.exitCode).toBe(0);
    const listJson = JSON.parse(listRes.stdout) as {
      activeProblemId: number;
      problems: Array<{ id: number; title: string }>;
    };
    expect(listJson.activeProblemId).toBe(1);
    expect(listJson.problems.map((p) => p.id)).toEqual([1, 704]);
  });
});
