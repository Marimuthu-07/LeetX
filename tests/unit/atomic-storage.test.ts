import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { StorageCorruptionError, WorkspaceNotInitializedError } from '../../src/core/errors.js';
import {
  atomicWriteJson,
  createDirExclusive,
  createFileExclusive,
  readValidatedJson,
  safeWriteText,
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

    // Case 3: Both unlink and close fail -> original writeErr is preserved
    const closeSpy3 = vi.fn(async () => {
      throw new Error('close failed');
    });
    const unlinkSpy3 = vi.fn(async () => {
      throw new Error('unlink failed');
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

    await expect(createFileExclusive(target, 'data', ops3)).rejects.toBe(writeErr);
    expect(unlinkSpy3).toHaveBeenCalledTimes(1);
    expect(closeSpy3).toHaveBeenCalledTimes(1);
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

  it('preserves original stat error when both handle.stat() and handle.close() fail in createFileExclusive', async () => {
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

    await expect(createFileExclusive('/tmp/does-not-matter.txt', 'data', ops)).rejects.toBe(
      statErr,
    );
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(unlinkSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
  });
});
