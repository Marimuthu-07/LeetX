import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NOTES_FILE_NAME } from '../../src/config/defaults.js';
import { ApproachMetadataSchema } from '../../src/config/schema.js';
import { ApproachManager } from '../../src/core/approach-manager.js';
import {
  ApproachNotFoundError,
  ConflictError,
  LeetxError,
  StagedContainerCleanupError,
  TransactionRollbackError,
} from '../../src/core/errors.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import { SubmissionManager } from '../../src/core/submission-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import {
  atomicWriteText,
  pathExists,
  pathExistsStrict,
  resolveRealLockKey,
} from '../../src/storage/atomic-fs.js';
import * as atomicFs from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-rb-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Phase 3c.2 — ProblemManager rollback hardening', () => {
  it('cleans up created problem directory and preserves original error when pickProblem fails', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    await workspace.initWorkspace({ defaultLanguage: 'java' });

    const originalErr = new Error('Simulated state write error');
    const spyState = vi.spyOn(storage, 'writeState').mockRejectedValueOnce(originalErr);

    await expect(
      problems.pickProblem({ id: 7, title: 'Reverse Integer' }),
    ).rejects.toBe(originalErr);
    spyState.mockRestore();

    expect(
      await pathExists(path.join(root, 'problems', '0007-reverse-integer')),
    ).toBe(false);
    expect((await storage.readState()).activeProblemId).toBeNull();
  });

  it('reports both original creation error and directory cleanup failure via TransactionRollbackError', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const cleanupErr = new Error('Injected EACCES on directory cleanup');
    const removeDirSpy = vi.fn(async () => {
      throw cleanupErr;
    });
    const problems = new ProblemManager(root, storage, { removeDir: removeDirSpy });
    await workspace.initWorkspace({ defaultLanguage: 'java' });

    const originalErr = new Error('Injected writeTestCases failure');
    vi.spyOn(storage, 'writeTestCases').mockRejectedValueOnce(originalErr);

    let caught: unknown;
    try {
      await problems.pickProblem({ id: 7, title: 'Reverse Integer' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TransactionRollbackError);
    expect(caught).toBeInstanceOf(LeetxError);
    const rb = caught as TransactionRollbackError;
    expect(rb.code).toBe('TRANSACTION_ROLLBACK_FAILED');
    expect(rb.operation).toBe('Problem creation');
    expect(rb.originalError).toBe(originalErr);
    expect(rb.cause).toBe(originalErr);
    expect(rb.rollbackFailures).toHaveLength(1);
    expect(rb.rollbackFailures[0]).toEqual({
      step: 'remove created problem directory',
      resource: path.join(root, 'problems', '0007-reverse-integer'),
      error: cleanupErr,
    });
    expect(rb.message).toContain('Injected writeTestCases failure');
    expect(rb.message).toContain('Injected EACCES on directory cleanup');
    expect(removeDirSpy).toHaveBeenCalledTimes(1);
  });

  it('never removes pre-existing or colliding directories when pickProblem rejects or succeeds', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const removeDirSpy = vi.fn(async (dirPath: string) => {
      await rm(dirPath, { recursive: true, force: true });
    });
    const problems = new ProblemManager(root, storage, { removeDir: removeDirSpy });
    await workspace.initWorkspace({ defaultLanguage: 'java' });

    const preExistingDir = path.join(root, 'problems', '0001-existing-custom');
    await mkdir(preExistingDir, { recursive: true });
    const keeperFile = path.join(preExistingDir, 'keep.txt');
    await writeFile(keeperFile, 'important user data', 'utf8');

    await expect(
      problems.pickProblem({ id: 1, title: 'Two Sum' }),
    ).rejects.toThrow(ConflictError);

    expect(removeDirSpy).not.toHaveBeenCalled();
    expect(await readFile(keeperFile, 'utf8')).toBe('important user data');

    // Successful pick still works normally
    const created = await problems.pickProblem({ id: 2, title: 'Add Two Numbers' });
    expect(created.created).toBe(true);
    expect(await pathExists(created.problemDir)).toBe(true);
  });

  it('rolls back created problem directory when post-creation resolveSubdirs throws, and reports rollback failures via TransactionRollbackError', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    await workspace.initWorkspace({ defaultLanguage: 'java' });

    const subdirErr = new Error('Injected post-creation resolveProblemSubdirs failure');
    const problemsCleanRollback = new ProblemManager(root, storage, {
      resolveSubdirs: () => {
        throw subdirErr;
      },
    });

    await expect(
      problemsCleanRollback.pickProblem({ id: 9, title: 'Palindrome Number' }),
    ).rejects.toBe(subdirErr);

    const targetDir = path.join(root, 'problems', '0009-palindrome-number');
    expect(await pathExists(targetDir)).toBe(false);

    const cleanupErr = new Error('Injected cleanup failure after resolveSubdirs error');
    const problemsFailedRollback = new ProblemManager(root, storage, {
      resolveSubdirs: () => {
        throw subdirErr;
      },
      removeDir: async () => {
        throw cleanupErr;
      },
    });

    let caught: unknown;
    try {
      await problemsFailedRollback.pickProblem({ id: 9, title: 'Palindrome Number' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TransactionRollbackError);
    const rb = caught as TransactionRollbackError;
    expect(rb.operation).toBe('Problem creation');
    expect(rb.originalError).toBe(subdirErr);
    expect(rb.rollbackFailures).toHaveLength(1);
    expect(rb.rollbackFailures[0]).toEqual({
      step: 'remove created problem directory',
      resource: targetDir,
      error: cleanupErr,
    });
  });
});

describe('Phase 3c.2 — WorkspaceManager rollback hardening', () => {
  it('restores config.json on state write failure and preserves original error', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    await workspace.initWorkspace({ defaultLanguage: 'java' });

    const stateErr = new Error('Injected state write error');
    const spyState = vi.spyOn(storage, 'writeState').mockRejectedValueOnce(stateErr);

    await expect(
      workspace.setConfigValue('defaultLanguage', 'python3'),
    ).rejects.toBe(stateErr);
    spyState.mockRestore();

    expect((await storage.readConfig()).defaultLanguage).toBe('java');
    expect((await storage.readState()).activeLanguage).toBe('java');

    // Normal configuration updates still succeed
    const updated = await workspace.setConfigValue('defaultLanguage', 'cpp');
    expect(updated.defaultLanguage).toBe('cpp');
    expect((await storage.readState()).activeLanguage).toBe('cpp');
  });

  it('reports both original error and config restoration failure when setConfigValue rollback fails', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    await workspace.initWorkspace({ defaultLanguage: 'java' });

    const stateErr = new Error('Injected state write error');
    const configRestoreErr = new Error('Injected config restoration error');
    vi.spyOn(storage, 'writeState').mockRejectedValueOnce(stateErr);

    const origWriteConfig = storage.writeConfig.bind(storage);
    let configWrites = 0;
    vi.spyOn(storage, 'writeConfig').mockImplementation(async (cfg) => {
      configWrites += 1;
      if (configWrites === 2) {
        throw configRestoreErr;
      }
      return origWriteConfig(cfg);
    });

    let caught: unknown;
    try {
      await workspace.setConfigValue('defaultLanguage', 'python3');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TransactionRollbackError);
    const rb = caught as TransactionRollbackError;
    expect(rb.operation).toBe('Configuration update');
    expect(rb.originalError).toBe(stateErr);
    expect(rb.cause).toBe(stateErr);
    expect(rb.rollbackFailures).toHaveLength(1);
    expect(rb.rollbackFailures[0]).toEqual({
      step: 'restore workspace config',
      resource: path.join(root, '.leetx', 'config.json'),
      error: configRestoreErr,
    });
    expect(rb.message).toContain('Injected state write error');
    expect(rb.message).toContain('Injected config restoration error');
    // Config file reflects the partial forward write that could not be rolled back
    expect((await storage.readConfig()).defaultLanguage).toBe('python3');
  });

  it('rolls back config.json when directories.problemsDir creation fails and reports rollback errors', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const dirErr = new Error('Injected mkdir failure');
    const workspace = new WorkspaceManager(root, storage, undefined, {
      ensureDir: async (dirPath) => {
        if (dirPath.endsWith('bad-problems')) {
          throw dirErr;
        }
        const { ensureDir } = await import('../../src/storage/atomic-fs.js');
        await ensureDir(dirPath);
      },
    });
    await workspace.initWorkspace({ defaultLanguage: 'java' });

    await expect(
      workspace.setConfigValue('directories.problemsDir', 'bad-problems'),
    ).rejects.toBe(dirErr);
    expect((await storage.readConfig()).directories.problemsDir).toBe('problems');

    // Now also fail config rollback on retry
    const restoreErr = new Error('Injected config restore failure');
    const origWriteConfig = storage.writeConfig.bind(storage);
    let calls = 0;
    const spyCfg = vi.spyOn(storage, 'writeConfig').mockImplementation(async (cfg) => {
      calls += 1;
      if (calls === 2) {
        throw restoreErr;
      }
      return origWriteConfig(cfg);
    });

    let caught: unknown;
    try {
      await workspace.setConfigValue('directories.problemsDir', 'bad-problems');
    } catch (err) {
      caught = err;
    }
    spyCfg.mockRestore();

    expect(caught).toBeInstanceOf(TransactionRollbackError);
    const rb = caught as TransactionRollbackError;
    expect(rb.originalError).toBe(dirErr);
    expect(rb.rollbackFailures).toHaveLength(1);
    expect(rb.rollbackFailures[0]?.error).toBe(restoreErr);
  });

  it('cleans up partially created empty problemsDir on failure without removing pre-existing directories', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const partialErr = new Error('Injected post-mkdir failure');

    const workspace = new WorkspaceManager(root, storage, undefined, {
      ensureDir: async (dirPath) => {
        const { ensureDir } = await import('../../src/storage/atomic-fs.js');
        await ensureDir(dirPath);
        if (dirPath.endsWith('partial-problems') || dirPath.endsWith('existing-problems')) {
          throw partialErr;
        }
      },
    });
    await workspace.initWorkspace({ defaultLanguage: 'java' });

    // 1. Directory did NOT exist before -> partially created empty dir is removed and config restored
    await expect(
      workspace.setConfigValue('directories.problemsDir', 'partial-problems'),
    ).rejects.toBe(partialErr);
    expect(await pathExists(path.join(root, 'partial-problems'))).toBe(false);
    expect((await storage.readConfig()).directories.problemsDir).toBe('problems');

    // 2. Directory ALREADY existed before -> must NOT be removed on failure
    const existingDir = path.join(root, 'existing-problems');
    await mkdir(existingDir, { recursive: true });
    await expect(
      workspace.setConfigValue('directories.problemsDir', 'existing-problems'),
    ).rejects.toBe(partialErr);
    expect(await pathExists(existingDir)).toBe(true);
    expect((await storage.readConfig()).directories.problemsDir).toBe('problems');
  });

  it('attempts every rollback step in initWorkspace even when multiple rollbacks fail simultaneously', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);

    // 1. Clean rollback leaves workspace uninitialized
    {
      const workspace = new WorkspaceManager(root, storage);
      const stateErr = new Error('Init state write failed');
      const spyState = vi.spyOn(storage, 'writeState').mockRejectedValueOnce(stateErr);

      await expect(workspace.initWorkspace()).rejects.toBe(stateErr);
      spyState.mockRestore();

      expect(await storage.isInitialized()).toBe(false);
      expect(await pathExists(path.join(root, '.leetx', 'languages.json'))).toBe(false);
    }

    // 2. Multiple simultaneous rollback failures do not abort remaining rollback steps
    {
      const root2 = await makeTempDir();
      const storage2 = new JsonStorageBackend(root2);
      const langUnlinkErr = new Error('Failed to unlink languages.json');
      const configUnlinkErr = new Error('Failed to unlink config.json');
      const unlinkedAttempts: string[] = [];
      const rmdirAttempts: string[] = [];

      const workspace2 = new WorkspaceManager(root2, storage2, undefined, {
        removeFile: async (filePath) => {
          unlinkedAttempts.push(filePath);
          if (filePath.endsWith('languages.json')) {
            throw langUnlinkErr;
          }
          if (filePath.endsWith('config.json')) {
            throw configUnlinkErr;
          }
          await unlink(filePath);
        },
        removeEmptyDir: async (dirPath) => {
          rmdirAttempts.push(dirPath);
          const { rmdir } = await import('node:fs/promises');
          await rmdir(dirPath);
        },
      });

      const stateErr = new Error('Init state write failed 2');
      vi.spyOn(storage2, 'writeState').mockRejectedValueOnce(stateErr);

      let caught: unknown;
      try {
        await workspace2.initWorkspace();
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(TransactionRollbackError);
      const rb = caught as TransactionRollbackError;
      expect(rb.operation).toBe('Workspace initialization');
      expect(rb.originalError).toBe(stateErr);
      expect(rb.rollbackFailures).toHaveLength(3);
      expect(rb.rollbackFailures[0]?.error).toBe(langUnlinkErr);
      expect(rb.rollbackFailures[1]?.error).toBe(configUnlinkErr);
      expect(rb.rollbackFailures[2]?.step).toBe('remove created .leetx directory');
      expect(unlinkedAttempts).toEqual([
        path.join(root2, '.leetx', 'state.json'),
        path.join(root2, '.leetx', 'languages.json'),
        path.join(root2, '.leetx', 'config.json'),
      ]);
      expect(rmdirAttempts).toEqual([
        path.join(root2, 'problems'),
        path.join(root2, '.leetx'),
      ]);
      expect(await pathExists(path.join(root2, 'problems'))).toBe(false);
    }
  });

  it('rolls back partial config/languages/directory writes during initWorkspace and preserves pre-existing files', async () => {
    // 1. writeConfig mutates config.json then throws -> config.json and newly created empty dirs removed
    {
      const root = await makeTempDir();
      const storage = new JsonStorageBackend(root);
      const workspace = new WorkspaceManager(root, storage);
      const cfgErr = new Error('writeConfig failed after mutating');
      const origWriteConfig = storage.writeConfig.bind(storage);
      vi.spyOn(storage, 'writeConfig').mockImplementationOnce(async (cfg) => {
        await origWriteConfig(cfg);
        throw cfgErr;
      });

      await expect(workspace.initWorkspace()).rejects.toBe(cfgErr);
      expect(await pathExists(path.join(root, '.leetx'))).toBe(false);
      expect(await pathExists(path.join(root, 'problems'))).toBe(false);
    }

    // 2. writeLanguageConfig mutates languages.json then throws -> languages.json, config.json, and empty dirs removed
    {
      const root = await makeTempDir();
      const storage = new JsonStorageBackend(root);
      const workspace = new WorkspaceManager(root, storage);
      const langErr = new Error('writeLanguageConfig failed after mutating');
      const origWriteLang = storage.writeLanguageConfig.bind(storage);
      vi.spyOn(storage, 'writeLanguageConfig').mockImplementationOnce(async (cfg) => {
        await origWriteLang(cfg);
        throw langErr;
      });

      await expect(workspace.initWorkspace()).rejects.toBe(langErr);
      expect(await pathExists(path.join(root, '.leetx'))).toBe(false);
      expect(await pathExists(path.join(root, 'problems'))).toBe(false);
    }

    // 3. Pre-existing .leetx/languages.json & problems/user.txt are preserved when initWorkspace fails
    {
      const root = await makeTempDir();
      const storage = new JsonStorageBackend(root);
      const workspace = new WorkspaceManager(root, storage);
      const leetxDir = path.join(root, '.leetx');
      const problemsDir = path.join(root, 'problems');
      await mkdir(leetxDir, { recursive: true });
      await mkdir(problemsDir, { recursive: true });
      const prevLangContent = '{"schemaVersion":1,"enabled":["cpp"],"languages":{},"updatedAt":"2026-01-01T00:00:00.000Z"}\n';
      await writeFile(path.join(leetxDir, 'languages.json'), prevLangContent, 'utf8');
      await writeFile(path.join(problemsDir, 'keep.txt'), 'user file', 'utf8');

      const stateErr = new Error('writeState failed with pre-existing files');
      vi.spyOn(storage, 'writeState').mockRejectedValueOnce(stateErr);

      await expect(workspace.initWorkspace()).rejects.toBe(stateErr);
      expect(await pathExists(path.join(leetxDir, 'config.json'))).toBe(false);
      expect(await readFile(path.join(leetxDir, 'languages.json'), 'utf8')).toBe(prevLangContent);
      expect(await readFile(path.join(problemsDir, 'keep.txt'), 'utf8')).toBe('user file');
    }

    // 4. Partially created problemsDir deleted after ensureDir fails, while pre-existing .leetx dir stays if non-empty
    {
      const root = await makeTempDir();
      const storage = new JsonStorageBackend(root);
      const mkErr = new Error('ensureDir failed on problemsDir');
      const workspace = new WorkspaceManager(root, storage, undefined, {
        ensureDir: async (dirPath) => {
          const { ensureDir } = await import('../../src/storage/atomic-fs.js');
          await ensureDir(dirPath);
          if (dirPath.endsWith('problems')) {
            throw mkErr;
          }
        },
      });
      await expect(workspace.initWorkspace()).rejects.toBe(mkErr);
      expect(await pathExists(path.join(root, 'problems'))).toBe(false);
      expect(await pathExists(path.join(root, '.leetx'))).toBe(false);
    }
  });

  it('treats ENOENT on problemsDir cleanup as success and still restores config when directory is non-empty', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);

    // 1. Cleanup encounters ENOENT (ensureDir failed before creating dir) -> original error preserved, config restored
    {
      const mkErr = new Error('mkdir permission denied');
      const workspace = new WorkspaceManager(root, storage, undefined, {
        ensureDir: async (dirPath) => {
          if (dirPath.endsWith('missing-problems')) {
            throw mkErr;
          }
          const { ensureDir } = await import('../../src/storage/atomic-fs.js');
          await ensureDir(dirPath);
        },
      });
      await workspace.initWorkspace({ defaultLanguage: 'java' });
      await expect(
        workspace.setConfigValue('directories.problemsDir', 'missing-problems'),
      ).rejects.toBe(mkErr);
      expect((await storage.readConfig()).directories.problemsDir).toBe('problems');
    }

    // 2. ensureDir partially creates directory and leaves a file inside -> rmdir fails (ENOTEMPTY) but config is STILL restored!
    {
      const root2 = await makeTempDir();
      const storage2 = new JsonStorageBackend(root2);
      const postErr = new Error('post-mkdir failure');
      const workspace2 = new WorkspaceManager(root2, storage2, undefined, {
        ensureDir: async (dirPath) => {
          const { ensureDir } = await import('../../src/storage/atomic-fs.js');
          await ensureDir(dirPath);
          if (dirPath.endsWith('nonempty-problems')) {
            await writeFile(path.join(dirPath, 'stray.txt'), 'keep me', 'utf8');
            throw postErr;
          }
        },
      });
      await workspace2.initWorkspace({ defaultLanguage: 'java' });

      let caught: unknown;
      try {
        await workspace2.setConfigValue('directories.problemsDir', 'nonempty-problems');
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(TransactionRollbackError);
      const rb = caught as TransactionRollbackError;
      expect(rb.originalError).toBe(postErr);
      expect(rb.rollbackFailures).toHaveLength(1);
      expect(rb.rollbackFailures[0]?.step).toBe('remove partially created problems directory');
      // Non-empty directory preserved, and config.json STILL restored!
      expect(await readFile(path.join(root2, 'nonempty-problems', 'stray.txt'), 'utf8')).toBe(
        'keep me',
      );
      expect((await storage2.readConfig()).directories.problemsDir).toBe('problems');
    }
  });
});

describe('Phase 3c.2 — ApproachManager & SubmissionManager rollback hardening', () => {
  it('attempts all rollback steps and reports multiple failures in ApproachManager.addApproach and removeApproach', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);

    const removeFileAttempts: string[] = [];
    const approaches = new ApproachManager(storage, problems, {
      removeFile: async (filePath) => {
        removeFileAttempts.push(filePath);
        if (filePath.endsWith('approach.json')) {
          throw new Error('Failed removing approach.json');
        }
        await unlink(filePath);
      },
    });

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });

    // 1. addApproach (new approach): writeState fails, writeProblem rollback fails, approach.json unlink fails -> solution file still removed!
    const stateErr = new Error('Injected addApproach state write failure');
    const problemRbErr = new Error('Injected restore problem failure');
    const spyState = vi.spyOn(storage, 'writeState').mockRejectedValueOnce(stateErr);
    const origWriteProblem = storage.writeProblem.bind(storage);
    let probCalls = 0;
    const spyProblem = vi.spyOn(storage, 'writeProblem').mockImplementation(async (dir, meta) => {
      probCalls += 1;
      if (probCalls === 2) {
        throw problemRbErr;
      }
      return origWriteProblem(dir, meta);
    });

    let caughtAdd: unknown;
    try {
      await approaches.addApproach({
        problemIdentifier: 1,
        name: 'hashmap',
        language: 'java',
        activate: true,
      });
    } catch (err) {
      caughtAdd = err;
    }
    spyState.mockRestore();
    spyProblem.mockRestore();

    expect(caughtAdd).toBeInstanceOf(TransactionRollbackError);
    const rbAdd = caughtAdd as TransactionRollbackError;
    expect(rbAdd.operation).toBe('Approach addition');
    expect(rbAdd.originalError).toBe(stateErr);
    expect(rbAdd.rollbackFailures).toHaveLength(3);
    expect(rbAdd.rollbackFailures[0]?.error).toBe(problemRbErr);
    expect(rbAdd.rollbackFailures[1]?.step).toBe('remove created approach metadata');
    expect(rbAdd.rollbackFailures[2]?.step).toBe('remove created approach directory');
    const solutionPath = path.join(
      root,
      'problems',
      '0001-two-sum',
      'approaches',
      'hashmap',
      'java',
      'Solution.java',
    );
    expect(removeFileAttempts).toContain(solutionPath);
    expect(await pathExists(solutionPath)).toBe(false);
    expect(await pathExists(path.dirname(solutionPath))).toBe(false);
    expect(
      await pathExists(path.join(root, 'problems', '0001-two-sum', 'approaches', 'hashmap', 'approach.json')),
    ).toBe(true);

    // 2. Cleanly add approach + submission, then test staged removeApproach with multiple simultaneous metadata rollback failures
    const approachesClean = new ApproachManager(storage, problems);
    const submissionsClean = new SubmissionManager(storage, problems, approachesClean);
    const added = await approachesClean.addApproach({
      problemIdentifier: 1,
      name: 'dp',
      language: 'java',
      activate: true,
    });
    const customSol = 'class Solution { int f() { return 42; } }\n';
    await writeFile(added.solutionFilePath, customSol, 'utf8');
    await submissionsClean.promoteApproach({
      problemIdentifier: 1,
      approachName: 'dp',
      language: 'java',
    });

    const manifestErr = new Error('Injected writeSubmissionManifest failure');
    const stateRbErr = new Error('Injected state restore failure');
    const probRbErr = new Error('Injected problem restore failure');

    // Fail forward on writeSubmissionManifest (1st call), then fail state rollback AND problem rollback -> staged dir MUST STILL be restored!
    const spyManifestFail = vi
      .spyOn(storage, 'writeSubmissionManifest')
      .mockRejectedValueOnce(manifestErr);
    const origWriteState = storage.writeState.bind(storage);
    let stCalls = 0;
    const spyStateRb = vi.spyOn(storage, 'writeState').mockImplementation(async (s) => {
      stCalls += 1;
      if (stCalls === 2) {
        throw stateRbErr;
      }
      return origWriteState(s);
    });
    const origWriteProb2 = storage.writeProblem.bind(storage);
    let probCalls2 = 0;
    const spyProbRb = vi.spyOn(storage, 'writeProblem').mockImplementation(async (dir, meta) => {
      probCalls2 += 1;
      if (probCalls2 === 2) {
        throw probRbErr;
      }
      return origWriteProb2(dir, meta);
    });
    const spyRestoreStaged = vi.spyOn(storage, 'restoreStagedApproachDir');

    let caughtRemove: unknown;
    try {
      await approachesClean.removeApproach(1, 'dp');
    } catch (err) {
      caughtRemove = err;
    }

    expect(spyRestoreStaged).toHaveBeenCalledTimes(1);
    spyManifestFail.mockRestore();
    spyStateRb.mockRestore();
    spyProbRb.mockRestore();
    spyRestoreStaged.mockRestore();

    expect(caughtRemove).toBeInstanceOf(TransactionRollbackError);
    const rbRemove = caughtRemove as TransactionRollbackError;
    expect(rbRemove.operation).toBe('Approach removal');
    expect(rbRemove.originalError).toBe(manifestErr);
    expect(rbRemove.rollbackFailures).toHaveLength(2);
    expect(rbRemove.rollbackFailures.map((f) => f.error)).toEqual([stateRbErr, probRbErr]);

    // Staged directory was restored back with all approach files intact!
    expect(await readFile(added.solutionFilePath, 'utf8')).toBe(customSol);
    expect(
      (await approachesClean.listApproaches(1)).approaches.map((a) => a.metadata.name),
    ).toEqual(['dp', 'hashmap']);
  });

  it('handles staging rename failure, clean metadata-fail restoration, final staged cleanup failure, and normal removal', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);
    const submissions = new SubmissionManager(storage, problems, approaches);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const appA = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'alpha',
      language: 'java',
      activate: true,
    });
    await approaches.addApproach({
      problemIdentifier: 1,
      name: 'beta',
      language: 'java',
    });
    const alphaCode = 'class Solution { /* alpha */ }\n';
    await writeFile(appA.solutionFilePath, alphaCode, 'utf8');
    await submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'alpha',
      language: 'java',
    });

    const problemDir = path.join(root, 'problems', '0001-two-sum');
    const approachesDir = path.join(problemDir, 'approaches');

    // 1. Path safety, owner binding, exclusive staging reservation, and legacy removal check
    expect('removeApproachDir' in storage).toBe(false);
    await expect(storage.stageApproachDir(approachesDir, '../escape')).rejects.toThrow(LeetxError);
    await expect(
      storage.restoreStagedApproachDir(
        approachesDir,
        'alpha',
        path.join(approachesDir, '.staging-alpha-invalid'),
      ),
    ).rejects.toThrow(LeetxError);

    // Restoring a valid staging directory under the wrong approach name must be rejected
    const stagedAlphaForMismatch = await storage.stageApproachDir(approachesDir, 'alpha');
    await expect(
      storage.restoreStagedApproachDir(approachesDir, 'beta', stagedAlphaForMismatch),
    ).rejects.toThrow(LeetxError);
    // Restore alpha cleanly back before continuing
    await storage.restoreStagedApproachDir(approachesDir, 'alpha', stagedAlphaForMismatch);

    // Existing staging destination is never overwritten (exclusive mkdir reservation)
    const fixedToken = '0123456789abcdef0123456789abcdef';
    const preOccupiedStaging = path.join(approachesDir, `.staging-alpha-${fixedToken}`);
    await mkdir(preOccupiedStaging, { recursive: true });
    await writeFile(path.join(preOccupiedStaging, 'existing.txt'), 'do not clobber', 'utf8');
    const storageFixedToken = new JsonStorageBackend(root, {
      generateStagingToken: () => fixedToken,
    });
    await expect(storageFixedToken.stageApproachDir(approachesDir, 'alpha')).rejects.toThrow(
      ConflictError,
    );
    expect(await readFile(path.join(preOccupiedStaging, 'existing.txt'), 'utf8')).toBe(
      'do not clobber',
    );
    expect(await readFile(appA.solutionFilePath, 'utf8')).toBe(alphaCode);
    await rm(preOccupiedStaging, { recursive: true, force: true });

    // 2. Staging rename failure leaves metadata & state completely untouched
    const stageErr = new Error('Injected stage rename failure');
    const spyStageFail = vi.spyOn(storage, 'stageApproachDir').mockRejectedValueOnce(stageErr);
    await expect(approaches.removeApproach(1, 'alpha')).rejects.toBe(stageErr);
    spyStageFail.mockRestore();
    expect((await storage.readProblem(problemDir)).activeApproach).toBe('alpha');
    expect(await readFile(appA.solutionFilePath, 'utf8')).toBe(alphaCode);

    // 3. Metadata update failure after staging -> metadata AND staged directory restored cleanly
    const manifestWriteErr = new Error('Injected manifest update failure');
    const spyManFail = vi
      .spyOn(storage, 'writeSubmissionManifest')
      .mockRejectedValueOnce(manifestWriteErr);
    await expect(approaches.removeApproach(1, 'alpha')).rejects.toBe(manifestWriteErr);
    spyManFail.mockRestore();
    expect((await storage.readProblem(problemDir)).activeApproach).toBe('alpha');
    expect((await storage.readState()).activeApproach).toBe('alpha');
    expect(await readFile(appA.solutionFilePath, 'utf8')).toBe(alphaCode);

    // 4. Final staged-directory deletion failure -> actionable error identifying staged path & retained staged data
    const cleanupErr = new Error('Injected EBUSY removing staged dir');
    let capturedStagedDir = '';
    const origRemoveStaged = storage.removeStagedApproachDir.bind(storage);
    const spyCleanFail = vi
      .spyOn(storage, 'removeStagedApproachDir')
      .mockImplementationOnce(async (_root, staged) => {
        capturedStagedDir = staged;
        throw cleanupErr;
      });

    let caughtCleanup: unknown;
    try {
      await approaches.removeApproach(1, 'alpha');
    } catch (err) {
      caughtCleanup = err;
    }
    spyCleanFail.mockRestore();

    expect(caughtCleanup).toBeInstanceOf(LeetxError);
    const cleanupLeetxErr = caughtCleanup as LeetxError;
    expect(cleanupLeetxErr.code).toBe('STAGED_CLEANUP_FAILED');
    expect(cleanupLeetxErr.cause).toBe(cleanupErr);
    expect(cleanupLeetxErr.message).toContain(capturedStagedDir);
    // Staged data is preserved on disk for recovery while listApproaches ignores hidden staging dir
    expect(await pathExists(capturedStagedDir)).toBe(true);
    expect(
      await readFile(path.join(capturedStagedDir, 'alpha', 'java', 'Solution.java'), 'utf8'),
    ).toBe(alphaCode);
    expect(
      (await approaches.listApproaches(1)).approaches.map((a) => a.metadata.name),
    ).toEqual(['beta']);
    expect((await storage.readProblem(problemDir)).activeApproach).toBe('beta');
    expect((await storage.readState()).activeApproach).toBe('beta');
    expect(
      (await storage.readSubmissionManifest(path.join(problemDir, 'submissions'))).entries.java?.stale,
    ).toBe(true);

    // Clean up retained staged dir via storage method, then verify normal removal on beta
    await origRemoveStaged(approachesDir, capturedStagedDir);
    expect(await pathExists(capturedStagedDir)).toBe(false);

    const removedBeta = await approaches.removeApproach(1, 'beta');
    expect(removedBeta.removedName).toBe('beta');
    expect(removedBeta.nextActiveApproach).toBeNull();
    expect((await approaches.listApproaches(1)).approaches).toHaveLength(0);
  });

  it('reports rollback errors and continues remaining rollbacks in SubmissionManager.promoteApproach', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const app1 = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'brute',
      language: 'java',
      activate: true,
    });
    const app2 = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'optimal',
      language: 'java',
    });
    await writeFile(app1.solutionFilePath, 'class Solution { /* v1 */ }\n', 'utf8');
    await writeFile(app2.solutionFilePath, 'class Solution { /* v2 */ }\n', 'utf8');

    const submissionsClean = new SubmissionManager(storage, problems, approaches);
    const promoted1 = await submissionsClean.promoteApproach({
      problemIdentifier: 1,
      approachName: 'brute',
      language: 'java',
    });

    // Now promote 'optimal' displacing 'brute', fail on 2nd writeApproach (displaced owner, after mutating it),
    // and fail displaced-owner rollback + promoted approach rollback + manifest rollback -> submission file MUST still be restored to v1!
    const writeTextCalls: string[] = [];
    const submissionsFaulty = new SubmissionManager(storage, problems, approaches, {
      writeTextFile: async (filePath, content) => {
        writeTextCalls.push(filePath);
        await atomicWriteText(filePath, content);
      },
    });

    const displacedErr = new Error('Injected displaced owner write failure');
    const displacedRbErr = new Error('Injected displaced owner restore failure');
    const promotedRbErr = new Error('Injected promoted approach restore failure');
    const manifestRbErr = new Error('Injected manifest restore failure');

    const origWriteApproach = storage.writeApproach.bind(storage);
    let appCalls = 0;
    const spyWriteApp = vi.spyOn(storage, 'writeApproach').mockImplementation(async (dir, meta) => {
      appCalls += 1;
      if (appCalls === 2) {
        // Simulate partial mutation of displaced owner before throwing
        await origWriteApproach(dir, meta);
        throw displacedErr;
      }
      if (appCalls === 3) {
        throw displacedRbErr;
      }
      if (appCalls === 4) {
        throw promotedRbErr;
      }
      return origWriteApproach(dir, meta);
    });

    const origWriteManifest = storage.writeSubmissionManifest.bind(storage);
    let manCalls = 0;
    const spyWriteMan = vi.spyOn(storage, 'writeSubmissionManifest').mockImplementation(async (dir, man) => {
      manCalls += 1;
      if (manCalls === 2) {
        throw manifestRbErr;
      }
      return origWriteManifest(dir, man);
    });

    let caughtPromote: unknown;
    try {
      await submissionsFaulty.promoteApproach({
        problemIdentifier: 1,
        approachName: 'optimal',
        language: 'java',
        overwrite: true,
      });
    } catch (err) {
      caughtPromote = err;
    }
    spyWriteApp.mockRestore();
    spyWriteMan.mockRestore();

    expect(caughtPromote).toBeInstanceOf(TransactionRollbackError);
    const rb = caughtPromote as TransactionRollbackError;
    expect(rb.operation).toBe('Submission promotion');
    expect(rb.originalError).toBe(displacedErr);
    expect(rb.rollbackFailures).toHaveLength(3);
    expect(rb.rollbackFailures.map((f) => f.error)).toEqual([
      displacedRbErr,
      promotedRbErr,
      manifestRbErr,
    ]);

    // Previous submission file content was STILL restored!
    expect(writeTextCalls).toEqual([promoted1.submissionFilePath, promoted1.submissionFilePath]);
    expect(await readFile(promoted1.submissionFilePath, 'utf8')).toBe(
      'class Solution { /* v1 */ }\n',
    );
  });

  it('protects submission file across partial overwrite failure, displaced-owner rollback, and pre-existing file conflicts', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const app1 = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'brute',
      language: 'java',
      activate: true,
    });
    const app2 = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'optimal',
      language: 'java',
    });
    await writeFile(app1.solutionFilePath, 'class Solution { /* brute v1 */ }\n', 'utf8');
    await writeFile(app2.solutionFilePath, 'class Solution { /* optimal v2 */ }\n', 'utf8');

    const submissionsClean = new SubmissionManager(storage, problems, approaches);
    const promoted = await submissionsClean.promoteApproach({
      problemIdentifier: 1,
      approachName: 'brute',
      language: 'java',
    });

    // 1. Pre-existing file conflict without overwrite or concurrent createFileExclusive=false never removes file
    await expect(
      submissionsClean.promoteApproach({
        problemIdentifier: 1,
        approachName: 'optimal',
        language: 'java',
      }),
    ).rejects.toThrow(ConflictError);
    expect(await readFile(promoted.submissionFilePath, 'utf8')).toBe(
      'class Solution { /* brute v1 */ }\n',
    );

    const subDir = path.dirname(promoted.submissionFilePath);
    await rm(promoted.submissionFilePath);
    // Simulate another process creating submission file between pathExists check and createFileExclusive
    const spyCreateRace = new SubmissionManager(storage, problems, approaches, {
      createFileExclusive: async (filePath) => {
        await writeFile(filePath, '// concurrent owner\n', 'utf8');
        return false;
      },
    });
    await expect(
      spyCreateRace.promoteApproach({
        problemIdentifier: 1,
        approachName: 'optimal',
        language: 'java',
      }),
    ).rejects.toThrow(ConflictError);
    expect(await readFile(path.join(subDir, 'Solution.java'), 'utf8')).toBe('// concurrent owner\n');

    // Restore brute submission cleanly for subsequent checks
    await atomicWriteText(promoted.submissionFilePath, 'class Solution { /* brute v1 */ }\n');

    // 2. Submission-file write failure after partial/observable mutation restores old submission file
    const partialWriteErr = new Error('Partial submission write failure');
    let writeCount = 0;
    const submissionsPartialWrite = new SubmissionManager(storage, problems, approaches, {
      writeTextFile: async (filePath, content) => {
        writeCount += 1;
        if (writeCount === 1) {
          await writeFile(filePath, '// CORRUPTED PARTIAL WRITE', 'utf8');
          throw partialWriteErr;
        }
        await atomicWriteText(filePath, content);
      },
    });
    await expect(
      submissionsPartialWrite.promoteApproach({
        problemIdentifier: 1,
        approachName: 'optimal',
        language: 'java',
        overwrite: true,
      }),
    ).rejects.toBe(partialWriteErr);
    expect(await readFile(promoted.submissionFilePath, 'utf8')).toBe(
      'class Solution { /* brute v1 */ }\n',
    );

    // 3. Successful overwrite preserves old submission file and displaced-owner metadata when displaced-owner write fails
    const displacedWriteErr = new Error('Displaced owner write failed after mutation');
    const origWriteApp = storage.writeApproach.bind(storage);
    let appCall = 0;
    const spyDisplacedFail = vi
      .spyOn(storage, 'writeApproach')
      .mockImplementation(async (dir, meta) => {
        appCall += 1;
        if (appCall === 2) {
          await origWriteApp(dir, meta);
          throw displacedWriteErr;
        }
        return origWriteApp(dir, meta);
      });

    await expect(
      submissionsClean.promoteApproach({
        problemIdentifier: 1,
        approachName: 'optimal',
        language: 'java',
        overwrite: true,
      }),
    ).rejects.toBe(displacedWriteErr);
    spyDisplacedFail.mockRestore();

    expect(await readFile(promoted.submissionFilePath, 'utf8')).toBe(
      'class Solution { /* brute v1 */ }\n',
    );
    expect(
      (await storage.readSubmissionManifest(path.dirname(subDir))).entries.java?.approachName,
    ).toBe('brute');
    expect((await storage.readApproach(app1.approachDir)).languages.java?.status).toBe('submitted');
    expect((await storage.readApproach(app2.approachDir)).languages.java?.status).toBe('stub');
  });

  it('reports rollback errors when adding a language to an existing approach or resolving a missing language file fails', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });

    const approachesClean = new ApproachManager(storage, problems);
    await approachesClean.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
      activate: true,
    });

    // 1. Existing approach adding python3: writeState fails, writeProblem restore fails -> approach.json & solution.py still rolled back
    const stateErr = new Error('Injected state write fail on existing approach');
    const probRbErr = new Error('Injected problem restore fail on existing approach');
    const spyState = vi.spyOn(storage, 'writeState').mockRejectedValueOnce(stateErr);
    const origWriteProblem = storage.writeProblem.bind(storage);
    let probCalls = 0;
    const spyProblem = vi.spyOn(storage, 'writeProblem').mockImplementation(async (dir, meta) => {
      probCalls += 1;
      if (probCalls === 2) {
        throw probRbErr;
      }
      return origWriteProblem(dir, meta);
    });

    let caughtExisting: unknown;
    try {
      await approachesClean.addApproach({
        problemIdentifier: 1,
        name: 'hashmap',
        language: 'python3',
      });
    } catch (err) {
      caughtExisting = err;
    }
    spyState.mockRestore();
    spyProblem.mockRestore();

    expect(caughtExisting).toBeInstanceOf(TransactionRollbackError);
    const rbExisting = caughtExisting as TransactionRollbackError;
    expect(rbExisting.originalError).toBe(stateErr);
    expect(rbExisting.rollbackFailures).toHaveLength(1);
    expect(rbExisting.rollbackFailures[0]?.error).toBe(probRbErr);

    const approachDir = path.join(root, 'problems', '0001-two-sum', 'approaches', 'hashmap');
    expect((await storage.readApproach(approachDir)).languages.python3).toBeUndefined();
    expect(await pathExists(path.join(approachDir, 'python3', 'solution.py'))).toBe(false);

    // 2. resolveSolutionFile with createLanguageIfMissing: writeApproach fails AND removeFile fails
    const unlinkErr = new Error('Injected unlink failure on resolveSolutionFile');
    const approachesFaulty = new ApproachManager(storage, problems, {
      removeFile: async () => {
        throw unlinkErr;
      },
    });
    const writeAppErr = new Error('Injected writeApproach failure');
    vi.spyOn(storage, 'writeApproach').mockRejectedValueOnce(writeAppErr);

    let caughtResolve: unknown;
    try {
      await approachesFaulty.resolveSolutionFile({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'cpp',
        createLanguageIfMissing: true,
      });
    } catch (err) {
      caughtResolve = err;
    }

    expect(caughtResolve).toBeInstanceOf(TransactionRollbackError);
    const rbResolve = caughtResolve as TransactionRollbackError;
    expect(rbResolve.operation).toBe('Solution file resolution');
    expect(rbResolve.originalError).toBe(writeAppErr);
    expect(rbResolve.rollbackFailures).toHaveLength(2);
    expect(rbResolve.rollbackFailures[0]?.step).toBe('remove created solution file');
    expect(rbResolve.rollbackFailures[0]?.error).toBe(unlinkErr);
    expect(rbResolve.rollbackFailures[1]?.step).toBe('remove created approach language directory');
    expect((await storage.readApproach(approachDir)).languages.cpp).toBeUndefined();
    expect(await pathExists(path.join(approachDir, 'cpp', 'solution.cpp'))).toBe(true);
  });

  it('rolls back partial writeApproach, writeProblem, and writeState mutations in ApproachManager.addApproach', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const initialState = await storage.readState();
    const initialProblem = await storage.readProblem(path.join(root, 'problems', '0001-two-sum'));

    // 1. writeApproach mutates approach.json and throws on new approach -> approach.json and solution file cleaned up
    {
      const appErr = new Error('writeApproach mutated then threw');
      const origWriteApp = storage.writeApproach.bind(storage);
      const spyApp = vi.spyOn(storage, 'writeApproach').mockImplementationOnce(async (dir, meta) => {
        await origWriteApp(dir, meta);
        throw appErr;
      });
      await expect(
        approaches.addApproach({ problemIdentifier: 1, name: 'dp', language: 'java' }),
      ).rejects.toBe(appErr);
      spyApp.mockRestore();

      const dpDir = path.join(root, 'problems', '0001-two-sum', 'approaches', 'dp');
      expect(await pathExists(path.join(dpDir, 'approach.json'))).toBe(false);
      expect(await pathExists(path.join(dpDir, 'java', 'Solution.java'))).toBe(false);
    }

    // 2. writeProblem mutates problem.json and throws -> problem.json restored, approach.json and solution file removed
    {
      const probErr = new Error('writeProblem mutated then threw');
      const origWriteProb = storage.writeProblem.bind(storage);
      const spyProb = vi.spyOn(storage, 'writeProblem').mockImplementationOnce(async (dir, meta) => {
        await origWriteProb(dir, meta);
        throw probErr;
      });
      await expect(
        approaches.addApproach({ problemIdentifier: 1, name: 'dp', language: 'java' }),
      ).rejects.toBe(probErr);
      spyProb.mockRestore();

      expect(await storage.readProblem(path.join(root, 'problems', '0001-two-sum'))).toEqual(
        initialProblem,
      );
      expect(
        await pathExists(
          path.join(root, 'problems', '0001-two-sum', 'approaches', 'dp', 'approach.json'),
        ),
      ).toBe(false);
    }

    // 3. writeState mutates state.json and throws -> state.json restored, problem.json restored, approach.json and solution removed
    {
      const stateErr = new Error('writeState mutated then threw');
      const origWriteState = storage.writeState.bind(storage);
      const spyState = vi.spyOn(storage, 'writeState').mockImplementationOnce(async (s) => {
        await origWriteState(s);
        throw stateErr;
      });
      await expect(
        approaches.addApproach({
          problemIdentifier: 1,
          name: 'dp',
          language: 'java',
          activate: true,
        }),
      ).rejects.toBe(stateErr);
      spyState.mockRestore();

      expect(await storage.readState()).toEqual(initialState);
      expect(await storage.readProblem(path.join(root, 'problems', '0001-two-sum'))).toEqual(
        initialProblem,
      );
    }

    // 4. Existing approach branch: writeState mutates and throws -> state, problem, and approach restored cleanly
    await approaches.addApproach({
      problemIdentifier: 1,
      name: 'dp',
      language: 'java',
      activate: true,
    });
    const stateBeforeLang = await storage.readState();
    const probBeforeLang = await storage.readProblem(path.join(root, 'problems', '0001-two-sum'));
    const appDir = path.join(root, 'problems', '0001-two-sum', 'approaches', 'dp');
    const appBeforeLang = await storage.readApproach(appDir);

    const stateErr2 = new Error('writeState mutated on existing approach');
    const origWriteState2 = storage.writeState.bind(storage);
    const spyState2 = vi.spyOn(storage, 'writeState').mockImplementationOnce(async (s) => {
      await origWriteState2(s);
      throw stateErr2;
    });
    await expect(
      approaches.addApproach({ problemIdentifier: 1, name: 'dp', language: 'python3' }),
    ).rejects.toBe(stateErr2);
    spyState2.mockRestore();

    expect(await storage.readState()).toEqual(stateBeforeLang);
    expect(await storage.readProblem(path.join(root, 'problems', '0001-two-sum'))).toEqual(
      probBeforeLang,
    );
    expect(await storage.readApproach(appDir)).toEqual(appBeforeLang);
    expect(await pathExists(path.join(appDir, 'python3', 'solution.py'))).toBe(false);
  });

  it('prevents pathExists failures in SubmissionManager rollback and treats cleanup ENOENT as success', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'dp',
      language: 'java',
      activate: true,
    });
    await writeFile(added.solutionFilePath, 'class Solution { /* dp */ }\n', 'utf8');

    const submissions = new SubmissionManager(storage, problems, approaches);
    const manifestWriteErr = new Error('Manifest write failed without creating file');

    // Simulate pathExists throwing EACCES during catch if rollback ever called it (must NOT be called in catch!)
    const origPathExists = atomicFs.pathExists;
    let inPromote = false;
    const spyPathExists = vi.spyOn(atomicFs, 'pathExists').mockImplementation(async (p) => {
      if (inPromote && (p.endsWith('manifest.json') || p.endsWith('Solution.java'))) {
        // After initial pre-transaction checks, any late pathExists call inside catch throws!
        if (spyWriteMan.mock.calls.length > 0) {
          throw new Error('pathExists should not be called in rollback');
        }
      }
      return origPathExists(p);
    });
    const spyWriteMan = vi
      .spyOn(storage, 'writeSubmissionManifest')
      .mockRejectedValueOnce(manifestWriteErr);

    inPromote = true;
    await expect(
      submissions.promoteApproach({
        problemIdentifier: 1,
        approachName: 'dp',
        language: 'java',
      }),
    ).rejects.toBe(manifestWriteErr);
    inPromote = false;

    spyWriteMan.mockRestore();
    spyPathExists.mockRestore();

    const subFile = path.join(
      root,
      'problems',
      '0001-two-sum',
      'submissions',
      'java',
      'Solution.java',
    );
    expect(await pathExists(subFile)).toBe(false);
    expect(
      await pathExists(path.join(root, 'problems', '0001-two-sum', 'submissions', 'manifest.json')),
    ).toBe(false);
  });
});

describe('Phase 3c.2 — Staged restoration collision, submission dir rollback, config-write transaction, and staging cleanup', () => {
  it('protects restoreStagedApproachDir against occupied destinations and concurrent in-process restoration', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const app1 = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'alpha',
      language: 'java',
      activate: true,
    });
    const approachesDir = path.join(root, 'problems', '0001-two-sum', 'approaches');

    // 1. Stage alpha, create an occupied alpha destination, and verify restore rejects and preserves both
    const stagedDir1 = await storage.stageApproachDir(approachesDir, 'alpha');
    const occupiedDir = path.join(approachesDir, 'alpha');
    await mkdir(occupiedDir, { recursive: true });
    await writeFile(path.join(occupiedDir, 'keep.txt'), 'occupied user file', 'utf8');

    await expect(
      storage.restoreStagedApproachDir(approachesDir, 'alpha', stagedDir1),
    ).rejects.toThrow(ConflictError);
    expect(await readFile(path.join(occupiedDir, 'keep.txt'), 'utf8')).toBe('occupied user file');
    expect(
      await pathExists(path.join(stagedDir1, 'alpha', 'java', 'Solution.java')),
    ).toBe(true);

    // 2. Concurrent in-process restoration race on the same destination is serialized by the staging lock
    await rm(occupiedDir, { recursive: true, force: true });
    // Re-create a second independent alpha and stage it so two staged dirs compete for 'alpha'
    await mkdir(path.join(occupiedDir, 'java'), { recursive: true });
    await writeFile(path.join(occupiedDir, 'java', 'Solution.java'), '// second alpha\n', 'utf8');
    const stagedDir2 = await storage.stageApproachDir(approachesDir, 'alpha');

    let releaseFirstRename!: () => void;
    const enteredFirstRename = new Promise<void>((res) => {
      releaseFirstRename = res;
    });
    let allowFirstRename!: () => void;
    const firstRenameGate = new Promise<void>((res) => {
      allowFirstRename = res;
    });

    let renameCall = 0;
    const lockedStorage = new JsonStorageBackend(root, {
      renameDir: async (oldPath, newPath) => {
        renameCall += 1;
        if (renameCall === 1) {
          releaseFirstRename();
          await firstRenameGate;
        }
        await rename(oldPath, newPath);
      },
    });

    const restore1 = lockedStorage.restoreStagedApproachDir(approachesDir, 'alpha', stagedDir1);
    await enteredFirstRename;

    let restore2Settled = false;
    const restore2 = lockedStorage
      .restoreStagedApproachDir(approachesDir, 'alpha', stagedDir2)
      .finally(() => {
        restore2Settled = true;
      });

    await Promise.resolve();
    await Promise.resolve();
    expect(restore2Settled).toBe(false);

    allowFirstRename();
    await restore1;
    await expect(restore2).rejects.toThrow(ConflictError);

    // First restored solution survives intact and second staged directory was NOT clobbered
    expect(await pathExists(app1.solutionFilePath)).toBe(true);
    expect(
      await readFile(path.join(stagedDir2, 'alpha', 'java', 'Solution.java'), 'utf8'),
    ).toBe('// second alpha\n');
  });

  it('preserves original rename error and reports staging cleanup failures in stageApproachDir', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'alpha',
      language: 'java',
    });
    await writeFile(added.solutionFilePath, 'class Solution { /* alpha */ }\n', 'utf8');
    const approachesDir = path.join(root, 'problems', '0001-two-sum', 'approaches');

    // 1. Rename fails -> empty staging container is cleaned up cleanly and original rename error propagates
    const renameErr1 = new Error('Injected EXDEV rename failure');
    const token1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const storageCleanCleanup = new JsonStorageBackend(root, {
      generateStagingToken: () => token1,
      renameDir: async () => {
        throw renameErr1;
      },
    });

    await expect(storageCleanCleanup.stageApproachDir(approachesDir, 'alpha')).rejects.toBe(
      renameErr1,
    );
    expect(await pathExists(path.join(approachesDir, `.staging-alpha-${token1}`))).toBe(false);
    expect(await readFile(added.solutionFilePath, 'utf8')).toBe('class Solution { /* alpha */ }\n');

    // 2. Rename fails AND container rmdir fails -> TransactionRollbackError retains original error and staging path
    const renameErr2 = new Error('Injected EBUSY rename failure');
    const cleanupErr = new Error('Injected EACCES rmdir failure');
    const token2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const storageFailCleanup = new JsonStorageBackend(root, {
      generateStagingToken: () => token2,
      renameDir: async () => {
        throw renameErr2;
      },
      removeEmptyDir: async () => {
        throw cleanupErr;
      },
    });

    let caught: unknown;
    try {
      await storageFailCleanup.stageApproachDir(approachesDir, 'alpha');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TransactionRollbackError);
    const rb = caught as TransactionRollbackError;
    expect(rb.operation).toBe('Approach staging');
    expect(rb.originalError).toBe(renameErr2);
    expect(rb.cause).toBe(renameErr2);
    expect(rb.rollbackFailures).toHaveLength(1);
    const expectedContainer = path.join(await realpath(approachesDir), `.staging-alpha-${token2}`);
    expect(rb.rollbackFailures[0]).toEqual({
      step: 'remove empty staging container',
      resource: expectedContainer,
      error: cleanupErr,
    });
    expect(rb.message).toContain(expectedContainer);
    expect(await readFile(added.solutionFilePath, 'utf8')).toBe('class Solution { /* alpha */ }\n');
  });

  it('rolls back partially created submission language directories and reports cleanup failures', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'dp',
      language: 'java',
    });
    await writeFile(added.solutionFilePath, 'class Solution { /* dp */ }\n', 'utf8');

    const submissionsDir = path.join(root, 'problems', '0001-two-sum', 'submissions');
    const submissionJavaDir = path.join(submissionsDir, 'java');

    // 1. ensureDir creates submissionLangDir and then throws -> newly created empty dir is removed
    const dirErr1 = new Error('Injected post-mkdir failure');
    const subPartialDirClean = new SubmissionManager(storage, problems, approaches, {
      ensureDir: async (dirPath) => {
        const { ensureDir } = await import('../../src/storage/atomic-fs.js');
        await ensureDir(dirPath);
        throw dirErr1;
      },
    });
    await expect(
      subPartialDirClean.promoteApproach({ problemIdentifier: 1, approachName: 'dp', language: 'java' }),
    ).rejects.toBe(dirErr1);
    expect(await pathExists(submissionJavaDir)).toBe(false);
    expect(await pathExists(submissionsDir)).toBe(true);

    // 2. Partial dir cleanup fails (rmdir rejects) -> original error and cleanup error both reported without masking
    const dirErr2 = new Error('Injected ensureDir failure 2');
    const rmdirErr = new Error('Injected rmdir EPERM');
    const subPartialDirFailCleanup = new SubmissionManager(storage, problems, approaches, {
      ensureDir: async (dirPath) => {
        const { ensureDir } = await import('../../src/storage/atomic-fs.js');
        await ensureDir(dirPath);
        throw dirErr2;
      },
      removeEmptyDir: async () => {
        throw rmdirErr;
      },
    });

    let caughtDirCleanup: unknown;
    try {
      await subPartialDirFailCleanup.promoteApproach({
        problemIdentifier: 1,
        approachName: 'dp',
        language: 'java',
      });
    } catch (err) {
      caughtDirCleanup = err;
    }

    expect(caughtDirCleanup).toBeInstanceOf(TransactionRollbackError);
    const rbDir = caughtDirCleanup as TransactionRollbackError;
    expect(rbDir.originalError).toBe(dirErr2);
    expect(rbDir.rollbackFailures).toHaveLength(1);
    expect(rbDir.rollbackFailures[0]).toEqual({
      step: 'remove created submission language directory',
      resource: submissionJavaDir,
      error: rmdirErr,
    });

    // 3. Pre-existing submissionLangDir (even if empty or containing user file) is NEVER removed on later failure
    await mkdir(submissionJavaDir, { recursive: true });
    await writeFile(path.join(submissionJavaDir, 'README.txt'), 'pre-existing', 'utf8');
    const manErr = new Error('Injected manifest fail with pre-existing lang dir');
    const spyMan = vi.spyOn(storage, 'writeSubmissionManifest').mockRejectedValueOnce(manErr);
    const subDefault = new SubmissionManager(storage, problems, approaches);

    await expect(
      subDefault.promoteApproach({ problemIdentifier: 1, approachName: 'dp', language: 'java' }),
    ).rejects.toBe(manErr);
    spyMan.mockRestore();

    expect(await readFile(path.join(submissionJavaDir, 'README.txt'), 'utf8')).toBe('pre-existing');
    expect(await pathExists(path.join(submissionJavaDir, 'Solution.java'))).toBe(false);

    // 4. Newly created submissionLangDir is also cleaned up after a later manifest failure when it was absent beforehand
    await rm(submissionJavaDir, { recursive: true, force: true });
    const spyMan2 = vi.spyOn(storage, 'writeSubmissionManifest').mockRejectedValueOnce(manErr);
    await expect(
      subDefault.promoteApproach({ problemIdentifier: 1, approachName: 'dp', language: 'java' }),
    ).rejects.toBe(manErr);
    spyMan2.mockRestore();
    expect(await pathExists(submissionJavaDir)).toBe(false);
  });

  it('restores config.json on writeConfig failure in setConfigValue (both atomic and non-atomic writers)', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    await workspace.initWorkspace({ defaultLanguage: 'java' });

    const configPath = path.join(root, '.leetx', 'config.json');
    const originalRaw = await readFile(configPath, 'utf8');

    // Non-atomic writer mutates config.json then throws -> setConfigValue restores original config
    const writeErr = new Error('Non-atomic writeConfig mutated then threw');
    const spyWriteCfg = vi.spyOn(storage, 'writeConfig').mockImplementationOnce(async (cfg) => {
      await writeFile(configPath, JSON.stringify({ ...cfg, workspaceName: 'CORRUPTED' }), 'utf8');
      throw writeErr;
    });

    await expect(workspace.setConfigValue('workspaceName', 'UpdatedName')).rejects.toBe(writeErr);
    spyWriteCfg.mockRestore();

    expect((await storage.readConfig()).workspaceName).toBe(path.basename(root));
    expect(await readFile(configPath, 'utf8')).toBe(originalRaw);

    // Production atomicWriteJson failure before rename leaves config intact and rollback succeeds
    const atomicErr = new Error('Simulated atomic write failure');
    const spyAtomicFail = vi.spyOn(storage, 'writeConfig').mockRejectedValueOnce(atomicErr);
    await expect(workspace.setConfigValue('workspaceName', 'UpdatedName')).rejects.toBe(atomicErr);
    spyAtomicFail.mockRestore();
    expect(await readFile(configPath, 'utf8')).toBe(originalRaw);
  });
});

describe('Phase 3c.2 — Final transaction safety corrections', () => {
  it('rolls back ApproachManager.addApproach on partial ensureDir, partial createFileExclusive, and metadata validation failures while preserving pre-existing dirs/files', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });

    const approachesDir = path.join(root, 'problems', '0001-two-sum', 'approaches');

    // 1. ensureDir partially creates approachDir/langDir and then rejects (new approach)
    {
      const mkErr = new Error('Injected post-ensureDir failure');
      const approachesPartialDir = new ApproachManager(storage, problems, {
        ensureDir: async (dirPath) => {
          const { ensureDir } = await import('../../src/storage/atomic-fs.js');
          await ensureDir(dirPath);
          throw mkErr;
        },
      });
      await expect(
        approachesPartialDir.addApproach({ problemIdentifier: 1, name: 'dp', language: 'java' }),
      ).rejects.toBe(mkErr);
      expect(await pathExists(path.join(approachesDir, 'dp'))).toBe(false);
    }

    // 2. createFileExclusive partially creates/mutates solution file and then rejects -> file and newly created dirs rolled back
    {
      const createErr = new Error('Injected partial createFileExclusive failure');
      const approachesPartialFile = new ApproachManager(storage, problems, {
        createFileExclusive: async (filePath) => {
          await writeFile(filePath, '// PARTIAL WRITE', 'utf8');
          throw createErr;
        },
      });
      await expect(
        approachesPartialFile.addApproach({ problemIdentifier: 1, name: 'dp', language: 'java' }),
      ).rejects.toBe(createErr);
      expect(await pathExists(path.join(approachesDir, 'dp'))).toBe(false);
    }

    // 3. Metadata validation (ApproachMetadataSchema.parse) fails after filesystem setup -> solution file & empty dirs rolled back
    {
      const parseErr = new Error('Injected schema validation failure');
      const spyParse = vi.spyOn(ApproachMetadataSchema, 'parse').mockImplementationOnce(() => {
        throw parseErr;
      });
      const approachesDefault = new ApproachManager(storage, problems);
      await expect(
        approachesDefault.addApproach({ problemIdentifier: 1, name: 'dp', language: 'java' }),
      ).rejects.toBe(parseErr);
      spyParse.mockRestore();
      expect(await pathExists(path.join(approachesDir, 'dp'))).toBe(false);
    }

    // 4. Pre-existing directory with user file is preserved when new-approach addApproach fails
    {
      const preExistingDpDir = path.join(approachesDir, 'dp');
      await mkdir(preExistingDpDir, { recursive: true });
      await writeFile(path.join(preExistingDpDir, 'scratch.txt'), 'keep me', 'utf8');

      const parseErr = new Error('Schema fail with pre-existing dir');
      const spyParse = vi.spyOn(ApproachMetadataSchema, 'parse').mockImplementationOnce(() => {
        throw parseErr;
      });
      const approachesDefault = new ApproachManager(storage, problems);
      await expect(
        approachesDefault.addApproach({ problemIdentifier: 1, name: 'dp', language: 'java' }),
      ).rejects.toBe(parseErr);
      spyParse.mockRestore();

      expect(await readFile(path.join(preExistingDpDir, 'scratch.txt'), 'utf8')).toBe('keep me');
      expect(await pathExists(path.join(preExistingDpDir, 'java'))).toBe(false);
      await rm(preExistingDpDir, { recursive: true, force: true });
    }

    // 5. Existing-approach branch: pre-existing approach dir & java file preserved when adding python3 fails at schema validation or createFileExclusive
    {
      const approachesDefault = new ApproachManager(storage, problems);
      const addedJava = await approachesDefault.addApproach({
        problemIdentifier: 1,
        name: 'dp',
        language: 'java',
      });
      await writeFile(addedJava.solutionFilePath, '// keep java', 'utf8');

      const pyDir = path.join(approachesDir, 'dp', 'python3');
      const parseErr = new Error('Existing branch schema fail');
      const spyParse = vi.spyOn(ApproachMetadataSchema, 'parse').mockImplementationOnce(() => {
        throw parseErr;
      });
      await expect(
        approachesDefault.addApproach({ problemIdentifier: 1, name: 'dp', language: 'python3' }),
      ).rejects.toBe(parseErr);
      spyParse.mockRestore();

      expect(await pathExists(pyDir)).toBe(false);
      expect(await readFile(addedJava.solutionFilePath, 'utf8')).toBe('// keep java');

      // Pre-existing solution file on disk with createFileExclusive returning false is NOT removed
      await mkdir(pyDir, { recursive: true });
      const pyFile = path.join(pyDir, 'solution.py');
      await writeFile(pyFile, '# existing user python', 'utf8');
      await expect(
        approachesDefault.addApproach({ problemIdentifier: 1, name: 'dp', language: 'python3' }),
      ).rejects.toThrow(ConflictError);
      expect(await readFile(pyFile, 'utf8')).toBe('# existing user python');
    }
  });

  it('prevents SubmissionManager.promoteApproach from racing with ApproachManager.removeApproach in the same process', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);
    const submissions = new SubmissionManager(storage, problems, approaches);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'alpha',
      language: 'java',
      activate: true,
    });
    await writeFile(added.solutionFilePath, 'class Solution { /* alpha */ }\n', 'utf8');

    let signalEnteredRemove!: () => void;
    const enteredRemove = new Promise<void>((res) => {
      signalEnteredRemove = res;
    });
    let releaseRemove!: () => void;
    const removeGate = new Promise<void>((res) => {
      releaseRemove = res;
    });

    const origStage = storage.stageApproachDir.bind(storage);
    vi.spyOn(storage, 'stageApproachDir').mockImplementationOnce(async (dir, name) => {
      signalEnteredRemove();
      await removeGate;
      return origStage(dir, name);
    });

    const spyManifest = vi.spyOn(storage, 'writeSubmissionManifest');

    const removePromise = approaches.removeApproach(1, 'alpha');
    await enteredRemove;

    let promoteSettled = false;
    const promotePromise = submissions
      .promoteApproach({ problemIdentifier: 1, approachName: 'alpha', language: 'java' })
      .finally(() => {
        promoteSettled = true;
      });

    // Yield microtasks: promoteApproach must wait behind the shared approach: lock
    await Promise.resolve();
    await Promise.resolve();
    expect(promoteSettled).toBe(false);
    expect(spyManifest).not.toHaveBeenCalled();

    releaseRemove();
    await removePromise;
    await expect(promotePromise).rejects.toThrow(ApproachNotFoundError);
    expect(spyManifest).not.toHaveBeenCalled();
    expect(
      await pathExists(
        path.join(root, 'problems', '0001-two-sum', 'submissions', 'java', 'Solution.java'),
      ),
    ).toBe(false);
  });

  it('propagates non-ENOENT errors from pathExistsStrict and resolveRealLockKey across managers', async () => {
    const eacces = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const enoent = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });

    // 1. Direct pathExistsStrict & resolveRealLockKey checks
    expect(
      await pathExistsStrict('/nonexistent/path', async () => {
        throw enoent;
      }),
    ).toBe(false);
    await expect(
      pathExistsStrict('/restricted/path', async () => {
        throw eacces;
      }),
    ).rejects.toBe(eacces);

    expect(
      await resolveRealLockKey('/nonexistent/ws', async () => {
        throw enoent;
      }),
    ).toBe(path.resolve('/nonexistent/ws'));
    await expect(
      resolveRealLockKey('/restricted/ws', async () => {
        throw eacces;
      }),
    ).rejects.toBe(eacces);

    // 2. Managers propagate EACCES from lstat ownership checks instead of misclassifying as absent
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);

    const wsFaultyInit = new WorkspaceManager(root, storage, undefined, {
      lstat: async () => {
        throw eacces;
      },
    });
    await expect(wsFaultyInit.initWorkspace()).rejects.toBe(eacces);

    const wsClean = new WorkspaceManager(root, storage);
    await wsClean.initWorkspace({ defaultLanguage: 'java' });

    const wsFaultyConfig = new WorkspaceManager(root, storage, undefined, {
      lstat: async () => {
        throw eacces;
      },
    });
    await expect(
      wsFaultyConfig.setConfigValue('directories.problemsDir', 'new-problems'),
    ).rejects.toBe(eacces);

    const problems = new ProblemManager(root, storage);
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const approachesClean = new ApproachManager(storage, problems);
    await approachesClean.addApproach({ problemIdentifier: 1, name: 'dp', language: 'java' });

    const approachesFaulty = new ApproachManager(storage, problems, {
      lstat: async () => {
        throw eacces;
      },
    });
    await expect(
      approachesFaulty.addApproach({ problemIdentifier: 1, name: 'dp', language: 'python3' }),
    ).rejects.toBe(eacces);

    const submissionsFaulty = new SubmissionManager(storage, problems, approachesClean, {
      lstat: async () => {
        throw eacces;
      },
    });
    await expect(
      submissionsFaulty.promoteApproach({ problemIdentifier: 1, approachName: 'dp', language: 'java' }),
    ).rejects.toBe(eacces);
  });

  it('never silently replaces an existing destination and separates payload restoration from staging-container cleanup failures', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'alpha',
      language: 'java',
      activate: true,
    });
    const code = 'class Solution { /* alpha */ }\n';
    await writeFile(added.solutionFilePath, code, 'utf8');
    const approachesDir = path.join(root, 'problems', '0001-two-sum', 'approaches');

    // 1. Existing empty destination directory is never replaced by restoreStagedApproachDir
    {
      const staged = await storage.stageApproachDir(approachesDir, 'alpha');
      const emptyDest = path.join(approachesDir, 'alpha');
      await mkdir(emptyDest);
      await expect(
        storage.restoreStagedApproachDir(approachesDir, 'alpha', staged),
      ).rejects.toThrow(ConflictError);
      expect(await pathExists(path.join(staged, 'alpha', 'java', 'Solution.java'))).toBe(true);
      await rm(emptyDest, { recursive: true, force: true });
      await storage.restoreStagedApproachDir(approachesDir, 'alpha', staged);
    }

    // 2. Direct restoreStagedApproachDir where rename succeeds but empty-container rmdir fails -> StagedContainerCleanupError
    {
      const rmdirErr = new Error('Injected EACCES removing empty container');
      const storageFailContainerRmdir = new JsonStorageBackend(root, {
        removeEmptyDir: async () => {
          throw rmdirErr;
        },
      });
      const staged = await storageFailContainerRmdir.stageApproachDir(approachesDir, 'alpha');

      let caught: unknown;
      try {
        await storageFailContainerRmdir.restoreStagedApproachDir(approachesDir, 'alpha', staged);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(StagedContainerCleanupError);
      const cleanupErr = caught as StagedContainerCleanupError;
      expect(cleanupErr.code).toBe('STAGED_CONTAINER_CLEANUP_FAILED');
      expect(cleanupErr.cause).toBe(rmdirErr);
      expect(cleanupErr.stagedDir).toBe(staged);
      expect(cleanupErr.restoredDestination).toBe(path.join(approachesDir, 'alpha'));
      // Payload WAS restored intact; orphaned container path is reported for manual cleanup
      expect(await readFile(added.solutionFilePath, 'utf8')).toBe(code);
      expect(await pathExists(staged)).toBe(true);
      await rm(staged, { recursive: true, force: true });
    }

    // 3. ApproachManager.removeApproach rollback when payload restores cleanly and only empty staging container rmdir fails ->
    // reports 'remove empty staging container' (NOT 'restore staged approach directory')
    {
      const rmdirErr = new Error('Injected EBUSY removing container in removeApproach rollback');
      const storageFailContainer = new JsonStorageBackend(root, {
        removeEmptyDir: async () => {
          throw rmdirErr;
        },
      });
      const problems2 = new ProblemManager(root, storageFailContainer);
      const approaches2 = new ApproachManager(storageFailContainer, problems2);

      const stateWriteErr = new Error('Injected state write failure');
      vi.spyOn(storageFailContainer, 'writeState').mockRejectedValueOnce(stateWriteErr);

      let caught: unknown;
      try {
        await approaches2.removeApproach(1, 'alpha');
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(TransactionRollbackError);
      const rb = caught as TransactionRollbackError;
      expect(rb.originalError).toBe(stateWriteErr);
      expect(rb.rollbackFailures).toHaveLength(1);
      expect(rb.rollbackFailures[0]?.step).toBe('remove empty staging container');
      expect(rb.rollbackFailures[0]?.error).toBeInstanceOf(StagedContainerCleanupError);
      expect(await readFile(added.solutionFilePath, 'utf8')).toBe(code);
      await rm(rb.rollbackFailures[0]!.resource, { recursive: true, force: true });
    }
  });
});

describe('ApproachManager.resolveSolutionFile rollback hardening', () => {
  it('removes partially created langDir when ensureDirFn creates it and then throws', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approachesClean = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    await approachesClean.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
      activate: true,
    });

    const dirErr = new Error('Injected partial ensureDir failure');
    const approaches = new ApproachManager(storage, problems, {
      ensureDir: async (dirPath) => {
        const { ensureDir } = await import('../../src/storage/atomic-fs.js');
        await ensureDir(dirPath);
        throw dirErr;
      },
    });

    await expect(
      approaches.resolveSolutionFile({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'python3',
        createLanguageIfMissing: true,
      }),
    ).rejects.toBe(dirErr);

    const approachDir = path.join(root, 'problems', '0001-two-sum', 'approaches', 'hashmap');
    expect(await pathExists(path.join(approachDir, 'python3'))).toBe(false);
    expect((await storage.readApproach(approachDir)).languages.python3).toBeUndefined();
  });

  it('removes partially created file and new langDir when exclusive file creation creates the file and throws', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approachesClean = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    await approachesClean.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
      activate: true,
    });

    const createErr = new Error('Injected partial createFileExclusive failure');
    const approaches = new ApproachManager(storage, problems, {
      createFileExclusive: async (filePath) => {
        await writeFile(filePath, '# partial file', 'utf8');
        throw createErr;
      },
    });

    await expect(
      approaches.resolveSolutionFile({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'python3',
        createLanguageIfMissing: true,
      }),
    ).rejects.toBe(createErr);

    const approachDir = path.join(root, 'problems', '0001-two-sum', 'approaches', 'hashmap');
    expect(await pathExists(path.join(approachDir, 'python3', 'solution.py'))).toBe(false);
    expect(await pathExists(path.join(approachDir, 'python3'))).toBe(false);
    expect((await storage.readApproach(approachDir)).languages.python3).toBeUndefined();
  });

  it('restores original metadata and cleans up file and langDir when writeApproach mutates metadata and throws', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
      activate: true,
    });

    const approachDir = path.join(root, 'problems', '0001-two-sum', 'approaches', 'hashmap');
    const approachJsonPath = path.join(approachDir, 'approach.json');
    const beforeMeta = await storage.readApproach(approachDir);

    const writeErr = new Error('Injected partial writeApproach failure');
    const spyWrite = vi.spyOn(storage, 'writeApproach').mockImplementationOnce(async (dir, meta) => {
      await writeFile(path.join(dir, 'approach.json'), JSON.stringify({ ...meta, corrupted: true }), 'utf8');
      throw writeErr;
    });

    await expect(
      approaches.resolveSolutionFile({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'python3',
        createLanguageIfMissing: true,
      }),
    ).rejects.toBe(writeErr);
    spyWrite.mockRestore();

    expect(await storage.readApproach(approachDir)).toEqual(beforeMeta);
    expect(await readFile(approachJsonPath, 'utf8')).not.toContain('corrupted');
    expect(await pathExists(path.join(approachDir, 'python3', 'solution.py'))).toBe(false);
    expect(await pathExists(path.join(approachDir, 'python3'))).toBe(false);
  });

  it('still cleans up created file and langDir when metadata restoration itself fails', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
      activate: true,
    });

    const approachDir = path.join(root, 'problems', '0001-two-sum', 'approaches', 'hashmap');
    const forwardErr = new Error('Injected forward writeApproach failure');
    const restoreErr = new Error('Injected restore writeApproach failure');

    let writeCalls = 0;
    const spyWrite = vi.spyOn(storage, 'writeApproach').mockImplementation(async (dir, meta) => {
      writeCalls += 1;
      if (writeCalls === 1) {
        await writeFile(path.join(dir, 'approach.json'), JSON.stringify(meta, null, 2), 'utf8');
        throw forwardErr;
      }
      throw restoreErr;
    });

    let caught: unknown;
    try {
      await approaches.resolveSolutionFile({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'python3',
        createLanguageIfMissing: true,
      });
    } catch (err) {
      caught = err;
    }
    spyWrite.mockRestore();

    expect(caught).toBeInstanceOf(TransactionRollbackError);
    const rb = caught as TransactionRollbackError;
    expect(rb.operation).toBe('Solution file resolution');
    expect(rb.originalError).toBe(forwardErr);
    expect(rb.rollbackFailures).toHaveLength(1);
    expect(rb.rollbackFailures[0]?.step).toBe('restore approach metadata');
    expect(rb.rollbackFailures[0]?.error).toBe(restoreErr);

    // File and empty language directory cleanup still ran and succeeded
    expect(await pathExists(path.join(approachDir, 'python3', 'solution.py'))).toBe(false);
    expect(await pathExists(path.join(approachDir, 'python3'))).toBe(false);
  });

  it('preserves pre-existing language directory and solution file when metadata write fails or exclusive creation finds existing file', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
      activate: true,
    });

    const approachDir = path.join(root, 'problems', '0001-two-sum', 'approaches', 'hashmap');
    const beforeMeta = await storage.readApproach(approachDir);

    // Pre-existing python3 directory containing an existing solution.py and extra user note
    const pyDir = path.join(approachDir, 'python3');
    const pyFile = path.join(pyDir, 'solution.py');
    const userNote = path.join(pyDir, 'notes.txt');
    await mkdir(pyDir, { recursive: true });
    await writeFile(pyFile, '# existing user python code\n', 'utf8');
    await writeFile(userNote, 'keep my note', 'utf8');

    const writeErr = new Error('Injected writeApproach failure with pre-existing files');
    const spyWrite = vi.spyOn(storage, 'writeApproach').mockRejectedValueOnce(writeErr);

    await expect(
      approaches.resolveSolutionFile({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'python3',
        createLanguageIfMissing: true,
      }),
    ).rejects.toBe(writeErr);
    spyWrite.mockRestore();

    expect(await readFile(pyFile, 'utf8')).toBe('# existing user python code\n');
    expect(await readFile(userNote, 'utf8')).toBe('keep my note');
    expect(await storage.readApproach(approachDir)).toEqual(beforeMeta);

    // Pre-existing empty cpp directory without solution.cpp: rollback removes newly created solution.cpp
    // but preserves the pre-existing cpp directory and any unrelated user file inside it
    const cppDir = path.join(approachDir, 'cpp');
    const cppNote = path.join(cppDir, 'scratch.txt');
    await mkdir(cppDir, { recursive: true });
    await writeFile(cppNote, 'keep cpp scratch', 'utf8');

    const cppWriteErr = new Error('Injected writeApproach failure for cpp');
    const spyCppWrite = vi.spyOn(storage, 'writeApproach').mockRejectedValueOnce(cppWriteErr);

    await expect(
      approaches.resolveSolutionFile({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'cpp',
        createLanguageIfMissing: true,
      }),
    ).rejects.toBe(cppWriteErr);
    spyCppWrite.mockRestore();

    expect(await pathExists(path.join(cppDir, 'solution.cpp'))).toBe(false);
    expect(await pathExists(cppDir)).toBe(true);
    expect(await readFile(cppNote, 'utf8')).toBe('keep cpp scratch');

    // Edge case: createFileExclusive returns false (file created externally/raced) -> never remove it
    const approachesFalseCreate = new ApproachManager(storage, problems, {
      createFileExclusive: async (filePath) => {
        await writeFile(filePath, '// externally created', 'utf8');
        return false;
      },
    });
    const spyFalseWrite = vi.spyOn(storage, 'writeApproach').mockRejectedValueOnce(cppWriteErr);
    await expect(
      approachesFalseCreate.resolveSolutionFile({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'cpp',
        createLanguageIfMissing: true,
      }),
    ).rejects.toBe(cppWriteErr);
    spyFalseWrite.mockRestore();
    expect(await readFile(path.join(cppDir, 'solution.cpp'), 'utf8')).toBe('// externally created');
  });

  it('creates missing language directory, solution file, and approach metadata normally on success', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
      activate: true,
    });

    const resolved = await approaches.resolveSolutionFile({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      createLanguageIfMissing: true,
    });

    expect(resolved.created).toBe(true);
    expect(resolved.language.id).toBe('python3');
    expect(resolved.approach.languages.python3?.entryFile).toBe('solution.py');
    expect(await pathExists(resolved.filePath)).toBe(true);

    const resolvedSecond = await approaches.resolveSolutionFile({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      createLanguageIfMissing: true,
    });
    expect(resolvedSecond.created).toBe(false);
    expect(resolvedSecond.filePath).toBe(resolved.filePath);
  });
});

describe('Phase 3c.2 — Submission exclusive-create & WorkspaceManager defaultLanguage rollback', () => {
  it('cleans up partial submission file and newly created empty directories when createFileExclusive throws, while preserving conflict files', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    const approaches = new ApproachManager(storage, problems);

    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
      activate: true,
    });
    await writeFile(added.solutionFilePath, 'class Solution {}\n', 'utf8');

    const problemDir = path.join(root, 'problems', '0001-two-sum');
    const submissionsDir = path.join(problemDir, 'submissions');
    const submissionJavaDir = path.join(submissionsDir, 'java');
    const submissionFile = path.join(submissionJavaDir, 'Solution.java');

    // 1. Pre-existing submissionsDir (from pickProblem), newly created submissionJavaDir, partial submission file ->
    // removes partial file & empty submissionJavaDir while preserving pre-existing submissionsDir
    const partialErr = new Error('Injected partial createFileExclusive failure');
    const submissionsPartial = new SubmissionManager(storage, problems, approaches, {
      createFileExclusive: async (filePath) => {
        await writeFile(filePath, '// PARTIAL SUBMISSION', 'utf8');
        throw partialErr;
      },
    });

    await expect(
      submissionsPartial.promoteApproach({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'java',
      }),
    ).rejects.toBe(partialErr);

    expect(await pathExists(submissionFile)).toBe(false);
    expect(await pathExists(submissionJavaDir)).toBe(false);
    expect(await pathExists(submissionsDir)).toBe(true);

    // 2. When submissionsDir does not exist beforehand, both submissionJavaDir and submissionsDir are removed cleanly
    await rm(submissionsDir, { recursive: true, force: true });
    await expect(
      submissionsPartial.promoteApproach({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'java',
      }),
    ).rejects.toBe(partialErr);

    expect(await pathExists(submissionFile)).toBe(false);
    expect(await pathExists(submissionJavaDir)).toBe(false);
    expect(await pathExists(submissionsDir)).toBe(false);

    // 3. Pre-existing non-empty submissionsDir (containing an unrelated file) is preserved even when empty submissionJavaDir & partial file are cleaned up
    await mkdir(submissionsDir, { recursive: true });
    const keepFile = path.join(submissionsDir, 'readme.txt');
    await writeFile(keepFile, 'keep submissions note', 'utf8');

    await expect(
      submissionsPartial.promoteApproach({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'java',
      }),
    ).rejects.toBe(partialErr);

    expect(await pathExists(submissionFile)).toBe(false);
    expect(await pathExists(submissionJavaDir)).toBe(false);
    expect(await readFile(keepFile, 'utf8')).toBe('keep submissions note');

    // 4. Exclusive creation returning false (ConflictError) when language dir pre-exists preserves the competing file on disk
    await mkdir(submissionJavaDir, { recursive: true });
    const submissionsConflict = new SubmissionManager(storage, problems, approaches, {
      createFileExclusive: async (filePath) => {
        await writeFile(filePath, '// existing competing file', 'utf8');
        return false;
      },
    });

    await expect(
      submissionsConflict.promoteApproach({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'java',
      }),
    ).rejects.toThrow(ConflictError);

    expect(await readFile(submissionFile, 'utf8')).toBe('// existing competing file');
  });

  it('restores both state and config when writeState partially mutates and throws on defaultLanguage update', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    await workspace.initWorkspace({ defaultLanguage: 'java' });
    await problems.pickProblem({ id: 1, title: 'Two Sum' });

    const beforeConfig = await storage.readConfig();
    const beforeState = await storage.readState();
    expect(beforeConfig.defaultLanguage).toBe('java');
    expect(beforeState.activeLanguage).toBe('java');
    expect(beforeState.activeProblemId).toBe(1);

    const statePath = path.join(root, '.leetx', 'state.json');
    const stateErr = new Error('Injected partial writeState failure on defaultLanguage update');
    const spyState = vi.spyOn(storage, 'writeState').mockImplementationOnce(async (nextState) => {
      await writeFile(statePath, JSON.stringify({ ...nextState, activeLanguage: 'python3' }, null, 2), 'utf8');
      throw stateErr;
    });

    await expect(workspace.setConfigValue('defaultLanguage', 'python3')).rejects.toBe(stateErr);
    spyState.mockRestore();

    expect(await storage.readConfig()).toEqual(beforeConfig);
    expect(await storage.readState()).toEqual(beforeState);
  });

  it('still restores config and reports state restoration failure when writeState rollback fails on defaultLanguage update', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    await workspace.initWorkspace({ defaultLanguage: 'java' });

    const beforeConfig = await storage.readConfig();
    const statePath = path.join(root, '.leetx', 'state.json');
    const forwardErr = new Error('Injected forward writeState failure');
    const restoreErr = new Error('Injected restore writeState failure');

    let stateCalls = 0;
    const spyState = vi.spyOn(storage, 'writeState').mockImplementation(async (nextState) => {
      stateCalls += 1;
      if (stateCalls === 1) {
        await writeFile(statePath, JSON.stringify({ ...nextState, activeLanguage: 'cpp' }, null, 2), 'utf8');
        throw forwardErr;
      }
      throw restoreErr;
    });

    let caught: unknown;
    try {
      await workspace.setConfigValue('defaultLanguage', 'cpp');
    } catch (err) {
      caught = err;
    }
    spyState.mockRestore();

    expect(caught).toBeInstanceOf(TransactionRollbackError);
    const rb = caught as TransactionRollbackError;
    expect(rb.operation).toBe('Configuration update');
    expect(rb.originalError).toBe(forwardErr);
    expect(rb.rollbackFailures).toHaveLength(1);
    expect(rb.rollbackFailures[0]?.step).toBe('restore workspace state');
    expect(rb.rollbackFailures[0]?.error).toBe(restoreErr);

    // Config restoration step still ran independently and succeeded
    expect(await storage.readConfig()).toEqual(beforeConfig);
  });

  it('updates both config.defaultLanguage and state.activeLanguage normally on success', async () => {
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    await workspace.initWorkspace({ defaultLanguage: 'java' });

    const updated = await workspace.setConfigValue('defaultLanguage', 'python3');
    expect(updated.defaultLanguage).toBe('python3');
    expect((await storage.readConfig()).defaultLanguage).toBe('python3');
    expect((await storage.readState()).activeLanguage).toBe('python3');
  });

  it('enforces .leetx directory containment on config/languages/state writes while preserving initialization when missing', async () => {
    const outsideDir = await makeTempDir();
    const sentinel = path.join(outsideDir, 'state.json');
    await writeFile(sentinel, 'EXTERNAL_STATE_SENTINEL', 'utf8');

    // 1. Missing .leetx initializes normally.
    const freshRoot = await makeTempDir();
    const freshStorage = new JsonStorageBackend(freshRoot);
    const freshWorkspace = new WorkspaceManager(freshRoot, freshStorage);
    await freshWorkspace.initWorkspace({ defaultLanguage: 'python3' });
    expect((await freshStorage.readConfig()).defaultLanguage).toBe('python3');
    expect((await freshStorage.readLanguageConfig()).enabled.length).toBeGreaterThan(0);
    expect((await freshStorage.readState()).activeLanguage).toBe('python3');

    // 2. Normal state write succeeds.
    const prevState = await freshStorage.readState();
    await freshStorage.writeState({ ...prevState, activeLanguage: 'cpp' });
    expect((await freshStorage.readState()).activeLanguage).toBe('cpp');

    // 3. Symlinked .leetx rejects writeConfig, writeLanguageConfig, and writeState without touching outsideDir.
    const symlinkRoot = await makeTempDir();
    const cfg = await freshStorage.readConfig();
    const langCfg = await freshStorage.readLanguageConfig();
    await symlink(outsideDir, path.join(symlinkRoot, '.leetx'));
    const symlinkStorage = new JsonStorageBackend(symlinkRoot);

    await expect(symlinkStorage.writeConfig(cfg)).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    await expect(symlinkStorage.writeLanguageConfig(langCfg)).rejects.toMatchObject({
      code: 'UNSAFE_PATH',
    });
    await expect(symlinkStorage.writeState(prevState)).rejects.toMatchObject({
      code: 'UNSAFE_PATH',
    });
    expect(await readFile(sentinel, 'utf8')).toBe('EXTERNAL_STATE_SENTINEL');
    expect(await pathExists(path.join(outsideDir, 'config.json'))).toBe(false);
    expect(await pathExists(path.join(outsideDir, 'languages.json'))).toBe(false);
  });

  it('rejects symlinked notes.md across getNotesPath, readNotes, and appendNote while preserving normal notes behavior', async () => {
    const outsideDir = await makeTempDir();
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    await writeFile(outsideSecret, 'TOP_SECRET_OUTSIDE_NOTES', 'utf8');

    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    await workspace.initWorkspace({ defaultLanguage: 'python3' });
    const picked = await problems.pickProblem({ id: 1, title: 'Two Sum' });

    // Normal notes flow
    const initial = await problems.readNotes(1);
    expect(initial.content).toContain('Two Sum');
    await problems.appendNote(1, 'Remember hash map');
    const updated = await problems.readNotes(1);
    expect(updated.content).toContain('Remember hash map');

    // Replace notes.md with symlink -> all notes methods reject with UNSAFE_PATH
    const notesPath = path.join(picked.problemDir, NOTES_FILE_NAME);
    await unlink(notesPath);
    await symlink(outsideSecret, notesPath);

    await expect(problems.getNotesPath(1)).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    const readErr = await problems.readNotes(1).catch((e: unknown) => e);
    expect(readErr).toBeInstanceOf(LeetxError);
    expect((readErr as LeetxError).code).toBe('UNSAFE_PATH');
    expect(String(readErr)).not.toContain('TOP_SECRET_OUTSIDE_NOTES');
    await expect(problems.appendNote(1, 'Should fail')).rejects.toMatchObject({
      code: 'UNSAFE_PATH',
    });
    expect(await readFile(outsideSecret, 'utf8')).toBe('TOP_SECRET_OUTSIDE_NOTES');
  });

  it('validates approaches root and rejects symlinked approach directories in listApproaches', async () => {
    const outsideDir = await makeTempDir();
    const root = await makeTempDir();
    const storage = new JsonStorageBackend(root);
    const workspace = new WorkspaceManager(root, storage);
    const problems = new ProblemManager(root, storage);
    await workspace.initWorkspace({ defaultLanguage: 'python3' });
    const picked = await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const approachesDir = path.join(picked.problemDir, 'approaches');

    // Missing and empty approaches directory return [].
    await rm(approachesDir, { recursive: true, force: true });
    expect(await storage.listApproaches(approachesDir)).toEqual([]);
    await mkdir(approachesDir, { recursive: true });
    expect(await storage.listApproaches(approachesDir)).toEqual([]);

    // Symlinked approach directory is rejected.
    await symlink(outsideDir, path.join(approachesDir, 'evil-link'));
    await expect(storage.listApproaches(approachesDir)).rejects.toMatchObject({
      code: 'UNSAFE_PATH',
    });

    // Symlinked approaches root is rejected.
    await rm(approachesDir, { recursive: true, force: true });
    await symlink(outsideDir, approachesDir);
    await expect(storage.listApproaches(approachesDir)).rejects.toMatchObject({
      code: 'UNSAFE_PATH',
    });
  });
});
