import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { StorageCorruptionError, WorkspaceNotInitializedError } from '../../src/core/errors.js';
import { atomicWriteJson, readValidatedJson, safeWriteText } from '../../src/storage/atomic-fs.js';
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
});
