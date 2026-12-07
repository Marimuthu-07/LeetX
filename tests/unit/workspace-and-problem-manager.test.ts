import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigValidationError, ConflictError } from '../../src/core/errors.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import { pathExists } from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-mgr-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('WorkspaceManager & ProblemManager', () => {
  it('initializes workspace cleanly and prevents silent re-init', async () => {
    const root = await makeTempWorkspace();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);

    const result = await workspace.initWorkspace({
      workspaceName: 'My Practice',
      defaultLanguage: 'python3',
    });

    expect(await pathExists(result.configPath)).toBe(true);
    expect(await pathExists(result.languagesPath)).toBe(true);
    expect(await pathExists(result.statePath)).toBe(true);
    expect(await pathExists(result.problemsDir)).toBe(true);
    expect(result.config.defaultLanguage).toBe('python3');

    await expect(workspace.initWorkspace()).rejects.toThrow(ConflictError);
  });

  it('validates config updates and supports custom problems directory', async () => {
    const root = await makeTempWorkspace();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    await workspace.initWorkspace();

    const updated = await workspace.setConfigValue('directories.problemsDir', 'custom-problems');
    expect(updated.directories.problemsDir).toBe('custom-problems');
    expect(await pathExists(path.join(root, 'custom-problems'))).toBe(true);

    await expect(workspace.setConfigValue('testTimeoutMs', 'not-a-number')).rejects.toThrow(
      ConfigValidationError,
    );
    await expect(workspace.setConfigValue('unknownKey', 'val')).rejects.toThrow(
      ConfigValidationError,
    );
  });

  it('scaffolds problems and preserves existing files when picking again', async () => {
    const root = await makeTempWorkspace();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);

    await workspace.initWorkspace();

    const firstPick = await problems.pickProblem({
      id: 1,
      title: 'Two Sum',
      difficulty: 'easy',
      tags: ['array', 'hash-table'],
    });

    expect(firstPick.created).toBe(true);
    expect(path.basename(firstPick.problemDir)).toBe('0001-two-sum');
    expect(await pathExists(path.join(firstPick.problemDir, 'problem.json'))).toBe(true);
    expect(await pathExists(path.join(firstPick.problemDir, 'README.md'))).toBe(true);
    expect(await pathExists(path.join(firstPick.problemDir, 'notes.md'))).toBe(true);
    expect(await pathExists(path.join(firstPick.problemDir, 'approaches'))).toBe(true);
    expect(await pathExists(path.join(firstPick.problemDir, 'submissions'))).toBe(true);
    expect(await pathExists(path.join(firstPick.problemDir, 'tests', 'examples.json'))).toBe(true);

    // Simulate user editing notes.md
    const notesPath = path.join(firstPick.problemDir, 'notes.md');
    await writeFile(notesPath, '# Custom user note\nKeep this intact!\n', 'utf8');

    const secondPick = await problems.pickProblem({
      id: 704,
      title: 'Binary Search',
      difficulty: 'easy',
      tags: ['binary-search'],
    });
    expect(secondPick.created).toBe(true);

    // Re-pick problem 1 and verify no overwrite occurred
    const rePick = await problems.pickProblem({ id: 1, title: 'Different Title' });
    expect(rePick.created).toBe(false);
    expect(rePick.metadata.title).toBe('Two Sum');
    expect(await readFile(notesPath, 'utf8')).toBe('# Custom user note\nKeep this intact!\n');

    const listed = await problems.listProblems({ tag: 'hash-table' });
    expect(listed.activeProblemId).toBe(1);
    expect(listed.problems).toHaveLength(1);
    expect(listed.problems[0]?.metadata.id).toBe(1);
  });

  it('runs doctor diagnostics without errors on initialized workspace', async () => {
    const root = await makeTempWorkspace();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);

    await workspace.initWorkspace();
    const report = await workspace.runDoctor();

    expect(report.hasErrors).toBe(false);
    expect(report.checks.some((c) => c.name === 'Node.js' && c.status === 'ok')).toBe(true);
    expect(report.checks.some((c) => c.name === 'Workspace' && c.status === 'ok')).toBe(true);
  });
});
