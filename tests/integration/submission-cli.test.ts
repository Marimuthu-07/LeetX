import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-submission-cli-int-'));
  tempDirs.push(dir);
  return dir;
}

async function runCliSubprocess(
  args: readonly string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_ENTRY, ...args],
      {
        cwd,
        env: { ...process.env, NO_COLOR: '1' },
      },
    );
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
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('leetx submission status CLI subprocess integration (offline non-TTY)', () => {
  it('exposes submission status help and rejects invalid inputs and unsupported providers offline without workspace mutations', async () => {
    const ws = await makeTempDir();

    const helpRes = await runCliSubprocess(['submission', 'status', '--help'], ws);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain('status [options] <submission-id>');
    expect(helpRes.stdout).toContain('-p, --provider <provider>');
    expect(helpRes.stdout).toContain('--json');

    // Invalid IDs fail before any provider lookup or network access, outside workspace
    const invalidLeadingSpace = await runCliSubprocess(
      ['submission', 'status', ' 12345'],
      ws,
    );
    expect(invalidLeadingSpace.exitCode).toBe(1);
    expect(invalidLeadingSpace.stderr).toContain('INVALID_IDENTIFIER');
    expect(await readdir(ws)).toEqual([]);

    const invalidAnsi = await runCliSubprocess(
      ['submission', 'status', '\x1b[31m12345'],
      ws,
    );
    expect(invalidAnsi.exitCode).toBe(1);
    expect(invalidAnsi.stderr).toContain('INVALID_IDENTIFIER');
    expect(invalidAnsi.stderr).not.toContain('\x1b');
    expect(await readdir(ws)).toEqual([]);

    // --provider local is rejected offline
    const localRes = await runCliSubprocess(
      ['submission', 'status', '2107390108', '--provider', 'local'],
      ws,
    );
    expect(localRes.exitCode).toBe(1);
    expect(localRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');
    expect(await readdir(ws)).toEqual([]);

    // Unknown provider is rejected offline
    const unknownRes = await runCliSubprocess(
      ['submission', 'status', '2107390108', '--provider', 'unknown-judge'],
      ws,
    );
    expect(unknownRes.exitCode).toBe(1);
    expect(unknownRes.stderr).toContain('PROVIDER_NOT_FOUND');
    expect(await readdir(ws)).toEqual([]);

    // Inside an initialized workspace, invalid invocations leave workspace files untouched
    expect(
      (
        await runCliSubprocess(
          ['init', '--yes', '--name', 'SubmissionStatusIntWS', '--lang', 'java'],
          ws,
        )
      ).exitCode,
    ).toBe(0);

    const configPath = path.join(ws, '.leetx', 'config.json');
    const statePath = path.join(ws, '.leetx', 'state.json');
    const configBefore = await readFile(configPath, 'utf8');
    const stateBefore = await readFile(statePath, 'utf8');

    const localInsideWs = await runCliSubprocess(
      ['submission', 'status', '2107390108', '--provider', 'LOCAL'],
      ws,
    );
    expect(localInsideWs.exitCode).toBe(1);
    expect(localInsideWs.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');

    expect(await readFile(configPath, 'utf8')).toBe(configBefore);
    expect(await readFile(statePath, 'utf8')).toBe(stateBefore);
  });
});
