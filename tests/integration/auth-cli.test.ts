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
  const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-auth-cli-int-'));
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

describe('leetx auth CLI subprocess integration (non-TTY)', () => {
  it('rejects non-TTY login and unknown credential flags cleanly', async () => {
    const dir = await makeTempDir();

    const nonTtyLogin = await runCliSubprocess(['auth', 'login'], dir);
    expect(nonTtyLogin.exitCode).toBe(1);
    expect(nonTtyLogin.stderr).toContain('NON_INTERACTIVE_TERMINAL');

    const sessionFlag = await runCliSubprocess(['auth', 'login', '--session', 'secret-val'], dir);
    expect(sessionFlag.exitCode).not.toBe(0);
    expect(sessionFlag.stderr).toContain('unknown option');
    expect(sessionFlag.stdout).not.toContain('secret-val');

    const csrfFlag = await runCliSubprocess(['auth', 'login', '--csrf', 'csrf-val'], dir);
    expect(csrfFlag.exitCode).not.toBe(0);
    expect(csrfFlag.stderr).toContain('unknown option');
    expect(csrfFlag.stdout).not.toContain('csrf-val');
  });

  it('runs auth status outside any LeetX workspace without requiring init or writing files', async () => {
    const emptyDir = await makeTempDir();

    const statusRes = await runCliSubprocess(['auth', 'status', '--json'], emptyDir);
    expect(statusRes.stderr).not.toContain('WORKSPACE_NOT_INITIALIZED');

    const parsed = JSON.parse(statusRes.stdout) as {
      providerId: string;
      state: string;
      authenticated: boolean;
    };
    expect(parsed.providerId).toBe('leetcode');
    expect(['unauthenticated', 'unverified', 'unavailable']).toContain(parsed.state);
    expect(parsed.authenticated).toBe(false);
    expect(statusRes.exitCode).toBe(parsed.state === 'unavailable' ? 1 : 0);

    await expect(readdir(emptyDir)).resolves.toEqual([]);
  });
});
