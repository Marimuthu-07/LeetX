import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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

    // Doctor --no-record leaves lastDoctorRunAt unchanged, while default doctor updates it
    const statePath = path.join(ws, '.leetx', 'state.json');
    const stateBeforeNoRecord = await readFile(statePath, 'utf8');
    const doctorNoRecord = await runCli(['doctor', '--no-record', '--json'], ws);
    expect(doctorNoRecord.exitCode).toBe(0);
    expect(await readFile(statePath, 'utf8')).toBe(stateBeforeNoRecord);

    // Doctor (default records lastDoctorRunAt)
    const doctorRes = await runCli(['doctor', '--json'], ws);
    expect(doctorRes.exitCode).toBe(0);
    expect(
      (JSON.parse(await readFile(statePath, 'utf8')) as { lastDoctorRunAt?: string })
        .lastDoctorRunAt,
    ).toBeDefined();
    const doctorJson = JSON.parse(doctorRes.stdout) as {
      hasErrors: boolean;
      checks: unknown[];
      languages: Array<{
        catalogued: boolean;
        executionVerified: boolean;
        descriptor: { id: string };
        toolchain: { detected: boolean };
      }>;
    };
    expect(doctorJson.hasErrors).toBe(false);
    expect(doctorJson.checks.length).toBeGreaterThan(0);
    expect(doctorJson.languages).toHaveLength(8);
    expect(
      doctorJson.languages.every(
        (l) =>
          l.catalogued &&
          l.executionVerified ===
            (l.descriptor.id === 'java' ||
              l.descriptor.id === 'python3' ||
              l.descriptor.id === 'cpp'),
      ),
    ).toBe(true);

    const doctorTextRes = await runCli(['doctor'], ws);
    expect(doctorTextRes.exitCode).toBe(0);
    expect(doctorTextRes.stdout).toContain('local execution: not implemented yet');
    expect(doctorTextRes.stdout).toMatch(/(execution verified|runner implemented \(toolchain missing\))/);
    expect(doctorTextRes.stdout.toLowerCase()).not.toContain('supported');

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

    // Phase 2: approaches (add multiple, add multiple languages, non-overwrite, list, remove confirmation)
    const addBrute = await runCli(
      ['approach', '1', 'add', '--name', 'brute-force', '--lang', 'java', '--time', 'O(n^2)', '--space', 'O(1)'],
      ws,
    );
    expect(addBrute.exitCode).toBe(0);

    const addHashJava = await runCli(
      ['approach', '1', 'add', '--name', 'hashmap', '--lang', 'java', '--time', 'O(n)', '--space', 'O(n)', '--activate'],
      ws,
    );
    expect(addHashJava.exitCode).toBe(0);

    const addHashPy = await runCli(
      ['approach', '1', 'add', '--name', 'hashmap', '--lang', 'python3'],
      ws,
    );
    expect(addHashPy.exitCode).toBe(0);

    const hashJavaFile = path.join(
      ws,
      'problems',
      '0001-two-sum',
      'approaches',
      'hashmap',
      'java',
      'Solution.java',
    );
    await writeFile(hashJavaFile, 'class Solution { /* custom */ }\n', 'utf8');

    // Never overwrite existing solution
    const overwriteAttempt = await runCli(
      ['approach', '1', 'add', '--name', 'hashmap', '--lang', 'java'],
      ws,
    );
    expect(overwriteAttempt.exitCode).toBe(1);
    expect(await readFile(hashJavaFile, 'utf8')).toBe('class Solution { /* custom */ }\n');

    // Never delete an approach without explicit confirmation
    const removeNoConfirm = await runCli(
      ['approach', '1', 'remove', '--name', 'brute-force'],
      ws,
    );
    expect(removeNoConfirm.exitCode).toBe(1);

    const listApproachesBefore = await runCli(['approach', '1', 'list', '--json'], ws);
    expect(listApproachesBefore.exitCode).toBe(0);
    const approachesBeforeJson = JSON.parse(listApproachesBefore.stdout) as {
      approaches: Array<{ name: string }>;
    };
    expect(approachesBeforeJson.approaches.map((a) => a.name)).toEqual(['brute-force', 'hashmap']);

    const removeConfirmed = await runCli(
      ['approach', '1', 'remove', '--name', 'brute-force', '--yes'],
      ws,
    );
    expect(removeConfirmed.exitCode).toBe(0);

    // Edit path resolution, notes, show, status, and promote
    const editRes = await runCli(
      ['edit', '1', '--approach', 'hashmap', '--lang', 'python3', '--print-path'],
      ws,
    );
    expect(editRes.exitCode).toBe(0);
    expect(editRes.stdout.trim()).toContain(path.join('hashmap', 'python3', 'solution.py'));

    const noteAppend = await runCli(['note', '1', '--append', 'Use map complement check'], ws);
    expect(noteAppend.exitCode).toBe(0);
    const noteShow = await runCli(['note', '1', '--show'], ws);
    expect(noteShow.exitCode).toBe(0);
    expect(noteShow.stdout).toContain('My personal notes');
    expect(noteShow.stdout).toContain('Use map complement check');

    const promoteRes = await runCli(
      ['promote', '1', '--approach', 'hashmap', '--lang', 'java'],
      ws,
    );
    expect(promoteRes.exitCode).toBe(0);
    const submissionJavaFile = path.join(
      ws,
      'problems',
      '0001-two-sum',
      'submissions',
      'java',
      'Solution.java',
    );
    expect(await readFile(submissionJavaFile, 'utf8')).toBe('class Solution { /* custom */ }\n');

    // Never overwrite existing submission without --force + explicit confirmation
    const rePromoteNoForce = await runCli(
      ['promote', '1', '--approach', 'hashmap', '--lang', 'java'],
      ws,
    );
    expect(rePromoteNoForce.exitCode).toBe(1);

    // --force without --yes in non-TTY must still refuse to overwrite
    const rePromoteForceNoYes = await runCli(
      ['promote', '1', '--approach', 'hashmap', '--lang', 'java', '--force'],
      ws,
    );
    expect(rePromoteForceNoYes.exitCode).toBe(1);

    // Reject traversal approach identifiers in CLI
    const badApproachCli = await runCli(
      ['approach', '1', 'add', '--name', '../escape'],
      ws,
    );
    expect(badApproachCli.exitCode).toBe(1);

    // Reject empty/punctuation-only problem title in CLI
    const badPickTitleCli = await runCli(
      ['pick', '2', '--title', '---'],
      ws,
    );
    expect(badPickTitleCli.exitCode).toBe(1);

    const showRes = await runCli(['show', '1', '--json'], ws);
    expect(showRes.exitCode).toBe(0);
    const showJson = JSON.parse(showRes.stdout) as {
      approaches: Array<{ name: string }>;
      submissions: Array<{ languageId: string; approachName: string }>;
    };
    expect(showJson.approaches.map((a) => a.name)).toEqual(['hashmap']);
    expect(showJson.submissions).toHaveLength(1);

    const statusRes = await runCli(['status', '--json'], ws);
    expect(statusRes.exitCode).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      totalProblems: number;
      byStatus: { in_progress: number; unstarted: number };
    };
    expect(statusJson.totalProblems).toBe(2);
    expect(statusJson.byStatus.in_progress).toBe(1);
    expect(statusJson.byStatus.unstarted).toBe(1);

    // Step 1 hardening: normalize defaultLanguage, reject unsafe directories & changing problemsDir with problems
    const normLang = await runCli(['config', 'set', 'defaultLanguage', 'py'], ws);
    expect(normLang.exitCode).toBe(0);
    const getNormLang = await runCli(['config', 'get', 'defaultLanguage'], ws);
    expect(getNormLang.stdout.trim()).toBe('python3');

    const badDir = await runCli(['config', 'set', 'directories.problemsDir', '../bad'], ws);
    expect(badDir.exitCode).toBe(1);
    const moveDirWithProblems = await runCli(
      ['config', 'set', 'directories.problemsDir', 'other-problems'],
      ws,
    );
    expect(moveDirWithProblems.exitCode).toBe(1);

    // edit --print-path must not change state.json active language/approach
    const stateBeforePrint = JSON.parse(
      await readFile(path.join(ws, '.leetx', 'state.json'), 'utf8'),
    ) as { activeLanguage: string | null };
    const printPathRes = await runCli(
      ['edit', '1', '--approach', 'hashmap', '--lang', 'java', '--print-path'],
      ws,
    );
    expect(printPathRes.exitCode).toBe(0);
    const stateAfterPrint = JSON.parse(
      await readFile(path.join(ws, '.leetx', 'state.json'), 'utf8'),
    ) as { activeLanguage: string | null };
    expect(stateAfterPrint.activeLanguage).toBe(stateBeforePrint.activeLanguage);

    // Removing a promoted approach warns and marks manifest entry stale
    const removePromoted = await runCli(
      ['approach', '1', 'remove', '--name', 'hashmap', '--yes'],
      ws,
    );
    expect(removePromoted.exitCode).toBe(0);
    expect(removePromoted.stdout).toContain('marked stale');

    const showStale = await runCli(['show', '1', '--json'], ws);
    expect(showStale.exitCode).toBe(0);
    const showStaleJson = JSON.parse(showStale.stdout) as {
      submissions: Array<{ stale?: boolean }>;
    };
    expect(showStaleJson.submissions[0]?.stale).toBe(true);

    // Symlinked CLI entrypoint works via realpath detection
    const symlinkCli = path.join(ws, 'leetx-symlink');
    await symlink(CLI_ENTRY, symlinkCli);
    const symlinkRes = await execFileAsync(process.execPath, [symlinkCli, '--version'], {
      cwd: ws,
    });
    expect(symlinkRes.stdout.trim()).toBe('0.1.0');
  }, 60000);

  it('syncs state.activeLanguage when defaultLanguage changes even after divergence', async () => {
    const ws = await makeTempWorkspace();

    expect((await runCli(['init', '--yes', '--name', 'LangWS', '--lang', 'java'], ws)).exitCode).toBe(0);
    expect((await runCli(['pick', '1', '--title', 'Two Sum', '--difficulty', 'easy'], ws)).exitCode).toBe(0);
    expect((await runCli(['approach', '1', 'add', '--name', 'hashmap', '--lang', 'java', '--activate'], ws)).exitCode).toBe(0);
    expect((await runCli(['approach', '1', 'add', '--name', 'hashmap', '--lang', 'python3'], ws)).exitCode).toBe(0);

    const normLang = await runCli(['config', 'set', 'defaultLanguage', 'py'], ws);
    expect(normLang.exitCode).toBe(0);
    const getNormLang = await runCli(['config', 'get', 'defaultLanguage'], ws);
    expect(getNormLang.stdout.trim()).toBe('python3');
    const stateAfterNormLang = JSON.parse(
      await readFile(path.join(ws, '.leetx', 'state.json'), 'utf8'),
    ) as { activeLanguage: string | null };
    expect(stateAfterNormLang.activeLanguage).toBe('python3');

    // Diverge activeLanguage to java via edit, then set defaultLanguage to python3 again and verify edit --print-path uses python3
    const switchToJava = await runCli(['edit', '1', '--approach', 'hashmap', '--lang', 'java'], ws);
    expect(switchToJava.exitCode).toBe(0);
    const stateDiverged = JSON.parse(
      await readFile(path.join(ws, '.leetx', 'state.json'), 'utf8'),
    ) as { activeLanguage: string | null };
    expect(stateDiverged.activeLanguage).toBe('java');

    const setPyAgain = await runCli(['config', 'set', 'defaultLanguage', 'py'], ws);
    expect(setPyAgain.exitCode).toBe(0);
    const editDefaultAfterSet = await runCli(
      ['edit', '1', '--approach', 'hashmap', '--print-path'],
      ws,
    );
    expect(editDefaultAfterSet.exitCode).toBe(0);
    expect(editDefaultAfterSet.stdout.trim()).toContain(path.join('hashmap', 'python3', 'solution.py'));
  }, 30000);

  it('runs CLI entrypoint when located in a path with spaces (directly and via symlink)', async () => {
    const baseDir = await makeTempWorkspace();
    await symlink(path.resolve(process.cwd(), 'node_modules'), path.join(baseDir, 'node_modules'));

    const spacedDir = path.join(baseDir, 'dir with spaces');
    await mkdir(spacedDir, { recursive: true });
    const spacedEntry = path.join(spacedDir, 'leetx entry.js');
    await copyFile(CLI_ENTRY, spacedEntry);

    const directRes = await execFileAsync(process.execPath, [spacedEntry, '--version'], {
      cwd: baseDir,
      env: { ...process.env, NO_COLOR: '1' },
    });
    expect(directRes.stdout.trim()).toBe('0.1.0');

    const binDir = path.join(baseDir, 'bin');
    await mkdir(binDir, { recursive: true });
    const binSymlink = path.join(binDir, 'leetx');
    await symlink(spacedEntry, binSymlink);

    const symlinkRes = await execFileAsync(process.execPath, [binSymlink, '--version'], {
      cwd: baseDir,
      env: { ...process.env, NO_COLOR: '1' },
    });
    expect(symlinkRes.stdout.trim()).toBe('0.1.0');
  }, 15000);
});
