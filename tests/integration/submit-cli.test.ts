import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-submit-cli-int-'));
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

describe('leetx submit CLI subprocess integration (offline non-TTY)', () => {
  it('exposes submit help and fails safely offline for local/unknown/mismatched providers without workspace mutations', async () => {
    const ws = await makeTempDir();

    // Help output exposes [problem-id] and supported options
    const helpRes = await runCliSubprocess(['submit', '--help'], ws);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain('submit [options] [problem-id]');
    expect(helpRes.stdout).toContain('-a, --approach <name>');
    expect(helpRes.stdout).toContain('-l, --lang <language>');
    expect(helpRes.stdout).toContain('-p, --provider <provider>');

    // Outside a workspace, default provider is local -> rejected offline without creating files
    const emptySubmit = await runCliSubprocess(['submit'], ws);
    expect(emptySubmit.exitCode).toBe(1);
    expect(emptySubmit.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');
    expect(await readdir(ws)).toEqual([]);

    // Outside a workspace with explicit --provider leetcode -> WORKSPACE_NOT_INITIALIZED offline
    const uninitLeetCode = await runCliSubprocess(['submit', '--provider', 'leetcode'], ws);
    expect(uninitLeetCode.exitCode).toBe(1);
    expect(uninitLeetCode.stderr).toContain('WORKSPACE_NOT_INITIALIZED');
    expect(await readdir(ws)).toEqual([]);

    // Initialize workspace, pick a local problem, add approach
    expect(
      (await runCliSubprocess(['init', '--yes', '--name', 'SubmitIntWS', '--lang', 'java'], ws))
        .exitCode,
    ).toBe(0);
    expect(
      (await runCliSubprocess(['pick', '1', '--title', 'Two Sum'], ws)).exitCode,
    ).toBe(0);
    expect(
      (await runCliSubprocess(['approach', '1', 'add', '--name', 'optimal', '--lang', 'java'], ws))
        .exitCode,
    ).toBe(0);

    const statePath = path.join(ws, '.leetx', 'state.json');
    const stateBefore = await readFile(statePath, 'utf8');

    // Default local provider is rejected offline
    const localDefaultRes = await runCliSubprocess(['submit'], ws);
    expect(localDefaultRes.exitCode).toBe(1);
    expect(localDefaultRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');

    // Explicit --provider local is rejected offline
    const localExplicitRes = await runCliSubprocess(['submit', '1', '--provider', 'local'], ws);
    expect(localExplicitRes.exitCode).toBe(1);
    expect(localExplicitRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');

    // Unknown provider is rejected offline
    const unknownProviderRes = await runCliSubprocess(
      ['submit', '1', '--provider', 'nonexistent'],
      ws,
    );
    expect(unknownProviderRes.exitCode).toBe(1);
    expect(unknownProviderRes.stderr).toContain('PROVIDER_NOT_FOUND');

    // Local problem cannot be submitted to --provider leetcode (fails before touching auth/network)
    const mismatchRes = await runCliSubprocess(['submit', '1', '--provider', 'leetcode'], ws);
    expect(mismatchRes.exitCode).toBe(1);
    expect(mismatchRes.stderr).toContain('CONFLICT');

    // Verify state and solution files were not altered
    const solutionPath = path.join(
      ws,
      'problems',
      '0001-two-sum',
      'approaches',
      'optimal',
      'java',
      'Solution.java',
    );
    const solutionContent = await readFile(solutionPath, 'utf8');
    expect(solutionContent.length).toBeGreaterThan(0);
    expect(await readFile(statePath, 'utf8')).toBe(stateBefore);

    // On a LeetCode-sourced problem, empty/symlink/tampered-entryFile fail offline before keyring or network
    const problemJsonPath = path.join(ws, 'problems', '0001-two-sum', 'problem.json');
    const problemMeta = JSON.parse(await readFile(problemJsonPath, 'utf8')) as {
      source: { provider: string; externalId?: string };
    };
    problemMeta.source = { provider: 'leetcode', externalId: '1' };
    await writeFile(problemJsonPath, JSON.stringify(problemMeta, null, 2), 'utf8');

    await writeFile(solutionPath, '   \n\t ', 'utf8');
    const emptyCodeRes = await runCliSubprocess(['submit', '1', '--provider', 'leetcode'], ws);
    expect(emptyCodeRes.exitCode).toBe(1);
    expect(emptyCodeRes.stderr).toContain('INVALID_SUBMISSION_REQUEST');
    expect(emptyCodeRes.stdout).toBe('');

    const outsideSecret = path.join(ws, 'outside.txt');
    await writeFile(outsideSecret, 'SECRET_FILE_CONTENT', 'utf8');
    await unlink(solutionPath);
    await symlink(outsideSecret, solutionPath);
    const symlinkRes = await runCliSubprocess(['submit', '1', '--provider', 'leetcode'], ws);
    expect(symlinkRes.exitCode).toBe(1);
    expect(symlinkRes.stderr).toContain('UNSAFE_PATH');
    expect(symlinkRes.stderr).not.toContain('SECRET_FILE_CONTENT');
    expect(symlinkRes.stdout).toBe('');

    const approachJsonPath = path.join(
      ws,
      'problems',
      '0001-two-sum',
      'approaches',
      'optimal',
      'approach.json',
    );
    const approachMeta = JSON.parse(await readFile(approachJsonPath, 'utf8')) as {
      languages: Record<string, { entryFile: string }>;
    };
    approachMeta.languages['java']!.entryFile = '../outside.txt';
    await writeFile(approachJsonPath, JSON.stringify(approachMeta, null, 2), 'utf8');
    const traversalRes = await runCliSubprocess(['submit', '1', '--provider', 'leetcode'], ws);
    expect(traversalRes.exitCode).toBe(1);
    expect(traversalRes.stderr).toContain('STORAGE_CORRUPTION');
    expect(traversalRes.stdout).toBe('');
  });
});
