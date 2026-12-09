import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceConfigSchema } from '../../src/config/schema.js';
import {
  ConfigValidationError,
  ConflictError,
  InvalidIdentifierError,
  StorageCorruptionError,
  UnsupportedLanguageError,
} from '../../src/core/errors.js';
import { SUPPORTED_LANGUAGES } from '../../src/languages/catalog.js';
import { ApproachManager } from '../../src/core/approach-manager.js';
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
    await expect(workspace.setConfigValue('directories.problemsDir', '../escape')).rejects.toThrow(
      ConfigValidationError,
    );
    await expect(workspace.setConfigValue('directories.approachesDir', '/tmp/abs')).rejects.toThrow(
      ConfigValidationError,
    );
    await expect(workspace.setConfigValue('directories.testsDir', 'nested/dir')).rejects.toThrow(
      ConfigValidationError,
    );
  });

  it('validates and normalizes defaultLanguage and refuses problemsDir change when problems exist', async () => {
    const root = await makeTempWorkspace();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);

    await expect(workspace.initWorkspace({ problemsDir: '../escape' })).rejects.toThrow(
      ConfigValidationError,
    );
    await expect(workspace.initWorkspace({ defaultLanguage: 'brainfuck' })).rejects.toThrow(
      UnsupportedLanguageError,
    );

    const init = await workspace.initWorkspace({ defaultLanguage: 'py' });
    expect(init.config.defaultLanguage).toBe('python3');
    expect((await storage.readState()).activeLanguage).toBe('python3');

    const updatedLang = await workspace.setConfigValue('defaultLanguage', 'c++');
    expect(updatedLang.defaultLanguage).toBe('cpp');

    let unsupportedMsg = '';
    try {
      await workspace.setConfigValue('defaultLanguage', 'nonexistent');
    } catch (err) {
      unsupportedMsg = err instanceof Error ? err.message : '';
    }
    for (const lang of SUPPORTED_LANGUAGES) {
      expect(unsupportedMsg).toContain(lang.id);
    }

    // Schema also enforces safe relative directory segments
    expect(() =>
      WorkspaceConfigSchema.parse({
        ...updatedLang,
        directories: { ...updatedLang.directories, problemsDir: '../bad' },
      }),
    ).toThrow();

    // Refuse changing problemsDir while problems exist
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    await expect(workspace.setConfigValue('directories.problemsDir', 'other-dir')).rejects.toThrow(
      ConflictError,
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
    const statePath = path.join(root, '.leetx', 'state.json');
    const initialState = await storage.readState();
    expect(initialState.lastDoctorRunAt ?? null).toBeNull();

    const stateBeforeNoRecord = await readFile(statePath, 'utf8');
    const noRecordReport = await workspace.runDoctor({ recordState: false });
    expect(noRecordReport.hasErrors).toBe(false);
    expect(await readFile(statePath, 'utf8')).toBe(stateBeforeNoRecord);
    expect((await storage.readState()).lastDoctorRunAt ?? null).toBeNull();

    const report = await workspace.runDoctor();
    expect(report.hasErrors).toBe(false);
    expect(typeof (await storage.readState()).lastDoctorRunAt).toBe('string');
    expect(report.checks.some((c) => c.name === 'Node.js' && c.status === 'ok')).toBe(true);
    expect(report.checks.some((c) => c.name === 'Workspace' && c.status === 'ok')).toBe(true);
  });

  it('rejects empty/unsafe problem titles or slugs and directory collisions without mutating state', async () => {
    const root = await makeTempWorkspace();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);

    await workspace.initWorkspace();

    await expect(problems.pickProblem({ id: 1, title: '---' })).rejects.toThrow(
      InvalidIdentifierError,
    );
    await expect(problems.pickProblem({ id: 1, title: '   ' })).rejects.toThrow(
      InvalidIdentifierError,
    );
    await expect(problems.pickProblem({ id: 1, slug: '../evil' })).rejects.toThrow(
      InvalidIdentifierError,
    );
    expect((await storage.readState()).activeProblemId).toBeNull();

    // Unrecognized directory colliding on generated directory name (no problem.json)
    const unrecognizedDir = path.join(root, 'problems', '0001-two-sum');
    await mkdir(unrecognizedDir, { recursive: true });
    const keeper = path.join(unrecognizedDir, 'user-file.txt');
    await writeFile(keeper, 'precious', 'utf8');

    await expect(problems.pickProblem({ id: 1, title: 'Two Sum' })).rejects.toThrow(ConflictError);
    // Even with a different title, ID prefix collision on 0001-* must fail safely
    await expect(problems.pickProblem({ id: 1, title: 'Other Title' })).rejects.toThrow(
      ConflictError,
    );
    expect(await readFile(keeper, 'utf8')).toBe('precious');
    expect((await storage.readState()).activeProblemId).toBeNull();

    // Malformed problem.json inside an existing directory must also fail safely without overwrite
    const corruptDir = path.join(root, 'problems', '0002-broken');
    await mkdir(corruptDir, { recursive: true });
    await writeFile(path.join(corruptDir, 'problem.json'), '{broken', 'utf8');
    await expect(problems.pickProblem({ id: 2, title: 'Broken' })).rejects.toThrow(
      StorageCorruptionError,
    );
    expect(await readFile(path.join(corruptDir, 'problem.json'), 'utf8')).toBe('{broken');
    expect((await storage.readState()).activeProblemId).toBeNull();
  });

  it('rolls back newly created problem directory if initialization fails before state update', async () => {
    const root = await makeTempWorkspace();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);

    await workspace.initWorkspace();

    const spyState = vi
      .spyOn(storage, 'writeState')
      .mockRejectedValueOnce(new Error('Simulated state failure'));

    await expect(problems.pickProblem({ id: 10, title: 'Regular Expression Matching' })).rejects.toThrow(
      'Simulated state failure',
    );
    spyState.mockRestore();

    expect(await pathExists(path.join(root, 'problems', '0010-regular-expression-matching'))).toBe(
      false,
    );
    expect((await storage.readState()).activeProblemId).toBeNull();
  });

  it('syncs state.activeLanguage on defaultLanguage change (with alias and divergence) and rolls back config on state write failure', async () => {
    const root = await makeTempWorkspace();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    const init = await workspace.initWorkspace({ defaultLanguage: 'java' });
    expect(init.config.defaultLanguage).toBe('java');
    expect((await storage.readState()).activeLanguage).toBe('java');

    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    await approaches.addApproach({ problemIdentifier: 1, name: 'hashmap', language: 'java' });
    await approaches.addApproach({ problemIdentifier: 1, name: 'hashmap', language: 'python3' });
    await approaches.addApproach({ problemIdentifier: 1, name: 'hashmap', language: 'cpp' });

    // Diverge state.activeLanguage explicitly to cpp while defaultLanguage is still java
    await approaches.activateContext(1, 'hashmap', 'cpp');
    expect((await storage.readState()).activeLanguage).toBe('cpp');

    // Setting defaultLanguage with an alias ("py") overrides even a diverged activeLanguage
    const updated = await workspace.setConfigValue('defaultLanguage', 'py');
    expect(updated.defaultLanguage).toBe('python3');
    expect((await storage.readState()).activeLanguage).toBe('python3');

    const resolved = await approaches.resolveSolutionFile({
      problemIdentifier: 1,
      approachName: 'hashmap',
    });
    expect(resolved.language.id).toBe('python3');

    // Roll back config.json if updating state.json fails
    const spyState = vi
      .spyOn(storage, 'writeState')
      .mockRejectedValueOnce(new Error('Simulated state write error'));

    await expect(workspace.setConfigValue('defaultLanguage', 'c++')).rejects.toThrow(
      'Simulated state write error',
    );
    spyState.mockRestore();

    expect((await storage.readConfig()).defaultLanguage).toBe('python3');
    expect((await storage.readState()).activeLanguage).toBe('python3');
  });
});
