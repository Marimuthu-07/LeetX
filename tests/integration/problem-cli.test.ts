import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-prob-cli-int-'));
  tempDirs.push(dir);
  return dir;
}

async function runCliSubprocess(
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

describe('leetx problem CLI subprocess integration (offline non-TTY)', () => {
  it('supports local problem pick offline, respects defaultProvider=local, and fails safely on unsupported/unknown providers', async () => {
    const ws = await makeTempDir();

    // Outside a workspace, problem search/daily default to local and do not touch disk or network
    const emptySearch = await runCliSubprocess(['problem', 'search', 'two-sum'], ws);
    expect(emptySearch.exitCode).toBe(1);
    expect(emptySearch.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');
    expect(await readdir(ws)).toEqual([]);

    // Initialize workspace cleanly
    const initRes = await runCliSubprocess(
      ['init', '--yes', '--name', 'SubprocessWS', '--lang', 'python3'],
      ws,
    );
    expect(initRes.exitCode).toBe(0);

    // Non-TTY `problem pick 1 --json` scaffolds local problem cleanly without hanging on prompts
    const pickRes = await runCliSubprocess(['problem', 'pick', '1', '--json'], ws);
    expect(pickRes.exitCode).toBe(0);
    const pickJson = JSON.parse(pickRes.stdout) as {
      provider: string;
      created: boolean;
      workspaceId: number;
      problem: { title: string; source: { provider: string } };
    };
    expect(pickJson.provider).toBe('local');
    expect(pickJson.created).toBe(true);
    expect(pickJson.workspaceId).toBe(1);
    expect(pickJson.problem.title).toBe('Problem 1');

    // `problem daily` under default local fails cleanly offline
    const dailyRes = await runCliSubprocess(['problem', 'daily'], ws);
    expect(dailyRes.exitCode).toBe(1);
    expect(dailyRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');

    // Unknown provider fails cleanly with PROVIDER_NOT_FOUND
    const unknownRes = await runCliSubprocess(
      ['problem', 'search', 'two-sum', '--provider', 'nonexistent'],
      ws,
    );
    expect(unknownRes.exitCode).toBe(1);
    expect(unknownRes.stderr).toContain('PROVIDER_NOT_FOUND');

    // Legacy top-level `leetx pick` continues working identically
    const legacyPick = await runCliSubprocess(['pick', '2', '--title', 'Legacy Local'], ws);
    expect(legacyPick.exitCode).toBe(0);
    expect(legacyPick.stdout).toContain('Created problem #2: Legacy Local');
  });
});
