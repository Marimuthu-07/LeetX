import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AtomicFileCleanupError,
  StorageCorruptionError,
  WorkspaceNotInitializedError,
} from '../../src/core/errors.js';
import {
  atomicWriteJson,
  atomicWriteText,
  createDirExclusive,
  createFileExclusive,
  readValidatedJson,
  safeWriteText,
  type AtomicWriteTextOps,
  type ExclusiveFileOps,
} from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-unit-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('atomic-fs and JsonStorageBackend', () => {
  it('writes and reads validated JSON atomically', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'nested', 'data.json');
    const schema = z.object({ count: z.number().int(), label: z.string() });

    await atomicWriteJson(target, { count: 42, label: 'ok' });
    const loaded = await readValidatedJson(target, schema);

    expect(loaded).toEqual({ count: 42, label: 'ok' });
  });

  it('never overwrites existing files in safeWriteText unless overwrite=true', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'notes.md');

    const first = await safeWriteText(filePath, 'user notes');
    const second = await safeWriteText(filePath, 'replacement');

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(await readFile(filePath, 'utf8')).toBe('user notes');

    const third = await safeWriteText(filePath, 'forced', { overwrite: true });
    expect(third).toBe(true);
    expect(await readFile(filePath, 'utf8')).toBe('forced');
  });

  it('allows only one concurrent writer in createFileExclusive / safeWriteText without clobbering', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'race-target.java');

    const attempts = Array.from({ length: 20 }, (_, i) =>
      createFileExclusive(filePath, `writer-${i}`),
    );
    const results = await Promise.all(attempts);

    const winners = results.filter((won) => won);
    expect(winners).toHaveLength(1);

    const winnerIndex = results.indexOf(true);
    expect(await readFile(filePath, 'utf8')).toBe(`writer-${winnerIndex}`);

    // Subsequent safeWriteText without overwrite also refuses to replace winner
    expect(await safeWriteText(filePath, 'late-writer')).toBe(false);
    expect(await readFile(filePath, 'utf8')).toBe(`writer-${winnerIndex}`);
  });

  it('allows only one concurrent creator in createDirExclusive', async () => {
    const dir = await makeTempDir();
    const targetDir = path.join(dir, '0001-two-sum');

    const results = await Promise.all(
      Array.from({ length: 10 }, () => createDirExclusive(targetDir)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await createDirExclusive(targetDir)).toBe(false);
  });

  it('cleans up safely on write failure and preserves the original write error', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'fail.txt');
    const writeErr = new Error('ENOSPC: disk full');

    // Case 1: Matching (dev, ino) unlinks the partial file and closes handle
    const closeSpy1 = vi.fn(async () => {});
    const unlinkSpy1 = vi.fn(async () => {});
    const ops1: ExclusiveFileOps = {
      ensureParentDir: async () => {},
      openExclusive: async () => ({
        stat: async () => ({ dev: 10, ino: 999 }),
        writeFile: async () => {
          throw writeErr;
        },
        close: closeSpy1,
      }),
      lstatPath: async () => ({ dev: 10, ino: 999, isSymbolicLink: () => false }),
      unlinkPath: unlinkSpy1,
    };

    await expect(createFileExclusive(target, 'data', ops1)).rejects.toBe(writeErr);
    expect(unlinkSpy1).toHaveBeenCalledTimes(1);
    expect(closeSpy1).toHaveBeenCalledTimes(1);

    // Case 2: Concurrently replaced destination (different ino) must NOT be unlinked
    const closeSpy2 = vi.fn(async () => {});
    const unlinkSpy2 = vi.fn(async () => {});
    const ops2: ExclusiveFileOps = {
      ensureParentDir: async () => {},
      openExclusive: async () => ({
        stat: async () => ({ dev: 10, ino: 999 }),
        writeFile: async () => {
          throw writeErr;
        },
        close: closeSpy2,
      }),
      lstatPath: async () => ({ dev: 10, ino: 1000, isSymbolicLink: () => false }),
      unlinkPath: unlinkSpy2,
    };

    await expect(createFileExclusive(target, 'data', ops2)).rejects.toBe(writeErr);
    expect(unlinkSpy2).not.toHaveBeenCalled();
    expect(closeSpy2).toHaveBeenCalledTimes(1);

    // Case 3: Both unlink and close fail -> AtomicFileCleanupError retains original writeErr and both cleanup failures
    const closeErr3 = new Error('close failed');
    const unlinkErr3 = new Error('unlink failed');
    const closeSpy3 = vi.fn(async () => {
      throw closeErr3;
    });
    const unlinkSpy3 = vi.fn(async () => {
      throw unlinkErr3;
    });
    const ops3: ExclusiveFileOps = {
      ensureParentDir: async () => {},
      openExclusive: async () => ({
        stat: async () => ({ dev: 10, ino: 999 }),
        writeFile: async () => {
          throw writeErr;
        },
        close: closeSpy3,
      }),
      lstatPath: async () => ({ dev: 10, ino: 999, isSymbolicLink: () => false }),
      unlinkPath: unlinkSpy3,
    };

    let caught3: unknown;
    try {
      await createFileExclusive(target, 'data', ops3);
    } catch (err) {
      caught3 = err;
    }
    expect(caught3).toBeInstanceOf(AtomicFileCleanupError);
    const cleanupErr3 = caught3 as AtomicFileCleanupError;
    expect(cleanupErr3.originalError).toBe(writeErr);
    expect(cleanupErr3.cause).toBe(writeErr);
    expect(cleanupErr3.filePath).toBe(target);
    expect(cleanupErr3.cleanupFailures).toEqual([
      { step: 'unlink partial file', error: unlinkErr3 },
      { step: 'close file handle', error: closeErr3 },
    ]);
    expect(cleanupErr3.message).toContain(target);
    expect(cleanupErr3.message).toContain('ENOSPC: disk full');
    expect(cleanupErr3.message).toContain('unlink failed');
    expect(cleanupErr3.message).toContain('close failed');
    expect(unlinkSpy3).toHaveBeenCalledTimes(1);
    expect(closeSpy3).toHaveBeenCalledTimes(1);

    // Case 4: Symlink at destination must NOT be unlinked
    const closeSpy4 = vi.fn(async () => {});
    const unlinkSpy4 = vi.fn(async () => {});
    const ops4: ExclusiveFileOps = {
      ensureParentDir: async () => {},
      openExclusive: async () => ({
        stat: async () => ({ dev: 10, ino: 999 }),
        writeFile: async () => {
          throw writeErr;
        },
        close: closeSpy4,
      }),
      lstatPath: async () => ({ dev: 10, ino: 999, isSymbolicLink: () => true }),
      unlinkPath: unlinkSpy4,
    };

    await expect(createFileExclusive(target, 'data', ops4)).rejects.toBe(writeErr);
    expect(unlinkSpy4).not.toHaveBeenCalled();
    expect(closeSpy4).toHaveBeenCalledTimes(1);
  });

  it('throws StorageCorruptionError on malformed JSON or schema mismatch', async () => {
    const dir = await makeTempDir();
    const badJsonPath = path.join(dir, 'broken.json');
    await writeFile(badJsonPath, '{ not valid json', 'utf8');

    const schema = z.object({ id: z.number().int() });
    await expect(readValidatedJson(badJsonPath, schema)).rejects.toThrow(StorageCorruptionError);

    const badSchemaPath = path.join(dir, 'bad-schema.json');
    await writeFile(badSchemaPath, JSON.stringify({ id: 'wrong-type' }), 'utf8');
    await expect(readValidatedJson(badSchemaPath, schema)).rejects.toThrow(StorageCorruptionError);
  });

  it('throws WorkspaceNotInitializedError before init', async () => {
    const dir = await makeTempDir();
    const storage = new JsonStorageBackend(dir);

    expect(await storage.isInitialized()).toBe(false);
    await expect(storage.readConfig()).rejects.toThrow(WorkspaceNotInitializedError);
  });

  it('rejects with original stat error, closes handle once, and does not unlink when handle.stat() fails in createFileExclusive', async () => {
    const statErr = new Error('Injected EIO on fstat');
    const closeSpy = vi.fn(async () => {});
    const unlinkSpy = vi.fn(async () => {});
    const writeSpy = vi.fn(async () => {});

    const ops: ExclusiveFileOps = {
      ensureParentDir: async () => {},
      openExclusive: async () => ({
        stat: async () => {
          throw statErr;
        },
        writeFile: writeSpy,
        close: closeSpy,
      }),
      lstatPath: async () => ({ dev: 1, ino: 1, isSymbolicLink: () => false }),
      unlinkPath: unlinkSpy,
    };

    await expect(createFileExclusive('/tmp/does-not-matter.txt', 'data', ops)).rejects.toBe(
      statErr,
    );
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(unlinkSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('rejects with original close error and does not unlink when write succeeds but handle.close() fails in createFileExclusive', async () => {
    const closeErr = new Error('Injected EIO on close');
    const closeSpy = vi.fn(async () => {
      throw closeErr;
    });
    const unlinkSpy = vi.fn(async () => {});
    const writeSpy = vi.fn(async () => {});

    const ops: ExclusiveFileOps = {
      ensureParentDir: async () => {},
      openExclusive: async () => ({
        stat: async () => ({ dev: 10, ino: 999 }),
        writeFile: writeSpy,
        close: closeSpy,
      }),
      lstatPath: async () => ({ dev: 10, ino: 999, isSymbolicLink: () => false }),
      unlinkPath: unlinkSpy,
    };

    await expect(createFileExclusive('/tmp/does-not-matter.txt', 'data', ops)).rejects.toBe(
      closeErr,
    );
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(unlinkSpy).not.toHaveBeenCalled();
  });

  it('reports AtomicFileCleanupError when handle.stat() and handle.close() both fail in createFileExclusive', async () => {
    const target = '/tmp/does-not-matter.txt';
    const statErr = new Error('Injected EIO on fstat');
    const closeErr = new Error('Injected EIO on close');
    const closeSpy = vi.fn(async () => {
      throw closeErr;
    });
    const unlinkSpy = vi.fn(async () => {});
    const writeSpy = vi.fn(async () => {});

    const ops: ExclusiveFileOps = {
      ensureParentDir: async () => {},
      openExclusive: async () => ({
        stat: async () => {
          throw statErr;
        },
        writeFile: writeSpy,
        close: closeSpy,
      }),
      lstatPath: async () => ({ dev: 10, ino: 999, isSymbolicLink: () => false }),
      unlinkPath: unlinkSpy,
    };

    let caught: unknown;
    try {
      await createFileExclusive(target, 'data', ops);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AtomicFileCleanupError);
    const cleanupErr = caught as AtomicFileCleanupError;
    expect(cleanupErr.originalError).toBe(statErr);
    expect(cleanupErr.cause).toBe(statErr);
    expect(cleanupErr.filePath).toBe(target);
    expect(cleanupErr.cleanupFailures).toEqual([{ step: 'close file handle', error: closeErr }]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(unlinkSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('reports AtomicFileCleanupError in createFileExclusive on write failure with unlink, lstat, or close failure and ignores ENOENT cleanup', async () => {
    const target = '/tmp/exclusive-cleanup.txt';
    const writeErr = new Error('ENOSPC: write failed');

    // 1. Write failure + unlink failure (close succeeds)
    const unlinkErr = Object.assign(new Error('EPERM: cannot unlink'), { code: 'EPERM' });
    const closeSpy1 = vi.fn(async () => {});
    let caughtUnlink: unknown;
    try {
      await createFileExclusive(target, 'data', {
        ensureParentDir: async () => {},
        openExclusive: async () => ({
          stat: async () => ({ dev: 10, ino: 999 }),
          writeFile: async () => {
            throw writeErr;
          },
          close: closeSpy1,
        }),
        lstatPath: async () => ({ dev: 10, ino: 999, isSymbolicLink: () => false }),
        unlinkPath: async () => {
          throw unlinkErr;
        },
      });
    } catch (err) {
      caughtUnlink = err;
    }
    expect(caughtUnlink).toBeInstanceOf(AtomicFileCleanupError);
    const errUnlink = caughtUnlink as AtomicFileCleanupError;
    expect(errUnlink.originalError).toBe(writeErr);
    expect(errUnlink.cause).toBe(writeErr);
    expect(errUnlink.filePath).toBe(target);
    expect(errUnlink.cleanupFailures).toEqual([{ step: 'unlink partial file', error: unlinkErr }]);
    expect(closeSpy1).toHaveBeenCalledTimes(1);

    // 2. Write failure + lstat failure (must NOT call unlinkPath)
    const lstatErr = Object.assign(new Error('EACCES: lstat denied'), { code: 'EACCES' });
    const unlinkSpy2 = vi.fn(async () => {});
    const closeErr2 = new Error('EIO: close failed after lstat');
    let caughtLstat: unknown;
    try {
      await createFileExclusive(target, 'data', {
        ensureParentDir: async () => {},
        openExclusive: async () => ({
          stat: async () => ({ dev: 10, ino: 999 }),
          writeFile: async () => {
            throw writeErr;
          },
          close: async () => {
            throw closeErr2;
          },
        }),
        lstatPath: async () => {
          throw lstatErr;
        },
        unlinkPath: unlinkSpy2,
      });
    } catch (err) {
      caughtLstat = err;
    }
    expect(unlinkSpy2).not.toHaveBeenCalled();
    expect(caughtLstat).toBeInstanceOf(AtomicFileCleanupError);
    const errLstat = caughtLstat as AtomicFileCleanupError;
    expect(errLstat.originalError).toBe(writeErr);
    expect(errLstat.cause).toBe(writeErr);
    expect(errLstat.filePath).toBe(target);
    expect(errLstat.cleanupFailures).toEqual([
      { step: 'inspect partial file', error: lstatErr },
      { step: 'close file handle', error: closeErr2 },
    ]);

    // 3. Write failure + close failure (unlink succeeds)
    const closeErr3 = new Error('EIO: close failed');
    const unlinkSpy3 = vi.fn(async () => {});
    let caughtClose: unknown;
    try {
      await createFileExclusive(target, 'data', {
        ensureParentDir: async () => {},
        openExclusive: async () => ({
          stat: async () => ({ dev: 10, ino: 999 }),
          writeFile: async () => {
            throw writeErr;
          },
          close: async () => {
            throw closeErr3;
          },
        }),
        lstatPath: async () => ({ dev: 10, ino: 999, isSymbolicLink: () => false }),
        unlinkPath: unlinkSpy3,
      });
    } catch (err) {
      caughtClose = err;
    }
    expect(unlinkSpy3).toHaveBeenCalledTimes(1);
    expect(caughtClose).toBeInstanceOf(AtomicFileCleanupError);
    const errClose = caughtClose as AtomicFileCleanupError;
    expect(errClose.originalError).toBe(writeErr);
    expect(errClose.cause).toBe(writeErr);
    expect(errClose.filePath).toBe(target);
    expect(errClose.cleanupFailures).toEqual([{ step: 'close file handle', error: closeErr3 }]);

    // 4. Write failure + ENOENT on lstatPath or unlinkPath -> preserves original writeErr
    const enoentErr = Object.assign(new Error('ENOENT: already gone'), { code: 'ENOENT' });
    const unlinkSpy4 = vi.fn(async () => {});
    await expect(
      createFileExclusive(target, 'data', {
        ensureParentDir: async () => {},
        openExclusive: async () => ({
          stat: async () => ({ dev: 10, ino: 999 }),
          writeFile: async () => {
            throw writeErr;
          },
          close: async () => {},
        }),
        lstatPath: async () => {
          throw enoentErr;
        },
        unlinkPath: unlinkSpy4,
      }),
    ).rejects.toBe(writeErr);
    expect(unlinkSpy4).not.toHaveBeenCalled();

    await expect(
      createFileExclusive(target, 'data', {
        ensureParentDir: async () => {},
        openExclusive: async () => ({
          stat: async () => ({ dev: 10, ino: 999 }),
          writeFile: async () => {
            throw writeErr;
          },
          close: async () => {},
        }),
        lstatPath: async () => ({ dev: 10, ino: 999, isSymbolicLink: () => false }),
        unlinkPath: async () => {
          throw enoentErr;
        },
      }),
    ).rejects.toBe(writeErr);
  });

  it('reports temp-file cleanup failure in atomicWriteText while ignoring ENOENT cleanup', async () => {
    const target = '/tmp/atomic-target.json';

    // 1. Rename fails AND temp-file unlink fails with EACCES -> throws AtomicFileCleanupError with tmpPath
    const renameErr = new Error('EXDEV: cross-device link not permitted');
    const unlinkErr = Object.assign(new Error('EACCES: unlink denied'), { code: 'EACCES' });
    let capturedTmpPath = '';

    const opsCleanupFail: AtomicWriteTextOps = {
      ensureParentDir: async () => {},
      writeFile: async (tmpPath) => {
        capturedTmpPath = tmpPath;
      },
      rename: async () => {
        throw renameErr;
      },
      unlink: async (tmpPath) => {
        expect(tmpPath).toBe(capturedTmpPath);
        throw unlinkErr;
      },
    };

    let caught: unknown;
    try {
      await atomicWriteText(target, '{"ok":true}\n', opsCleanupFail);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AtomicFileCleanupError);
    const cleanupErr = caught as AtomicFileCleanupError;
    expect(capturedTmpPath).toContain('.atomic-target.json.');
    expect(cleanupErr.filePath).toBe(capturedTmpPath);
    expect(cleanupErr.originalError).toBe(renameErr);
    expect(cleanupErr.cause).toBe(renameErr);
    expect(cleanupErr.cleanupFailures).toEqual([{ step: 'unlink temporary file', error: unlinkErr }]);
    expect(cleanupErr.message).toContain(capturedTmpPath);
    expect(cleanupErr.message).toContain(renameErr.message);
    expect(cleanupErr.message).toContain(unlinkErr.message);

    // 2. Write fails AND temp-file unlink returns ENOENT -> preserves original write error
    const writeErr = new Error('ENOSPC: no space left on device');
    const enoentErr = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
    const unlinkSpyEnoent = vi.fn(async () => {
      throw enoentErr;
    });

    await expect(
      atomicWriteText(target, 'payload', {
        ensureParentDir: async () => {},
        writeFile: async () => {
          throw writeErr;
        },
        rename: async () => {},
        unlink: unlinkSpyEnoent,
      }),
    ).rejects.toBe(writeErr);
    expect(unlinkSpyEnoent).toHaveBeenCalledTimes(1);

    // 3. Rename fails AND temp-file unlink succeeds -> preserves original rename error
    const unlinkSpyOk = vi.fn(async () => {});
    await expect(
      atomicWriteText(target, 'payload', {
        ensureParentDir: async () => {},
        writeFile: async () => {},
        rename: async () => {
          throw renameErr;
        },
        unlink: unlinkSpyOk,
      }),
    ).rejects.toBe(renameErr);
    expect(unlinkSpyOk).toHaveBeenCalledTimes(1);
  });
});
