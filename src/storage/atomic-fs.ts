import { constants as fsConstants } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ZodType } from 'zod';
import { StorageCorruptionError } from '../core/errors.js';

export interface ExclusiveFileHandleLike {
  stat(): Promise<{ readonly dev: number | bigint; readonly ino: number | bigint }>;
  writeFile(data: string, options: { readonly encoding: BufferEncoding }): Promise<void>;
  close(): Promise<void>;
}

export interface ExclusiveFileOps {
  readonly ensureParentDir: (dirPath: string) => Promise<void>;
  readonly openExclusive: (filePath: string) => Promise<ExclusiveFileHandleLike>;
  readonly lstatPath: (
    filePath: string,
  ) => Promise<{
    readonly dev: number | bigint;
    readonly ino: number | bigint;
    isSymbolicLink(): boolean;
  }>;
  readonly unlinkPath: (filePath: string) => Promise<void>;
}

const DEFAULT_EXCLUSIVE_FILE_OPS: ExclusiveFileOps = {
  ensureParentDir: ensureDir,
  openExclusive: (filePath: string) => open(filePath, 'wx', 0o644),
  lstatPath: (filePath: string) => lstat(filePath),
  unlinkPath: (filePath: string) => unlink(filePath),
};

const inProcessLocks = new Map<string, Promise<void>>();

export async function resolveRealLockKey(
  targetPath: string,
  realpathFn: (target: string) => Promise<string> = realpath,
): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await realpathFn(resolved);
  } catch (error) {
    if (isEnoentError(error)) {
      return resolved;
    }
    throw error;
  }
}

/**
 * Serializes async operations per lock key within a single Node.js process (FIFO).
 * Does not coordinate across separate OS processes.
 */
export async function withInProcessLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = inProcessLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  inProcessLocks.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (inProcessLocks.get(key) === tail) {
      inProcessLocks.delete(key);
    }
  }
}

export function isEnoentError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

export async function removeIgnoringEnoent(
  removeFn: (targetPath: string) => Promise<void>,
  targetPath: string,
): Promise<void> {
  try {
    await removeFn(targetPath);
  } catch (error) {
    if (isEnoentError(error)) {
      return;
    }
    throw error;
  }
}

/**
 * Checks whether a path exists using `lstat` (does not follow symlinks).
 * Returns `false` only when `lstat` fails with `ENOENT`; propagates `EACCES` and all other errors.
 */
export async function pathExistsStrict(
  targetPath: string,
  lstatFn: (target: string) => Promise<unknown> = lstat,
): Promise<boolean> {
  try {
    await lstatFn(targetPath);
    return true;
  } catch (error) {
    if (isEnoentError(error)) {
      return false;
    }
    throw error;
  }
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true });
}

/**
 * Atomically creates a directory only if it does not already exist (recursive: false).
 * Returns true if created, or false if the destination already existed (EEXIST).
 */
export async function createDirExclusive(dirPath: string): Promise<boolean> {
  await ensureDir(path.dirname(dirPath));

  try {
    await mkdir(dirPath, { recursive: false });
    return true;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

/**
 * Atomically creates a new file only if it does not already exist (O_CREAT | O_EXCL via 'wx').
 * On write failure, verifies via (dev, ino) that the path still points to the created file before
 * unlinking, closes the handle reliably, and preserves the original write error if cleanup fails.
 */
export async function createFileExclusive(
  filePath: string,
  content: string,
  ops: ExclusiveFileOps = DEFAULT_EXCLUSIVE_FILE_OPS,
): Promise<boolean> {
  await ops.ensureParentDir(path.dirname(filePath));

  let handle: ExclusiveFileHandleLike;
  try {
    handle = await ops.openExclusive(filePath);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'EEXIST') {
      return false;
    }
    throw error;
  }

  let primaryError: unknown = undefined;
  let wrote = false;

  try {
    const createdStat = await handle.stat();
    try {
      await handle.writeFile(content, { encoding: 'utf8' });
      wrote = true;
    } catch (writeError) {
      primaryError = writeError;
      try {
        const currentStat = await ops.lstatPath(filePath);
        if (
          !currentStat.isSymbolicLink() &&
          createdStat.ino !== 0 &&
          createdStat.ino !== 0n &&
          currentStat.dev === createdStat.dev &&
          currentStat.ino === createdStat.ino
        ) {
          await ops.unlinkPath(filePath);
        }
      } catch {
        // Best-effort cleanup; preserve primaryError even if lstat or unlink fails.
      }
    }
  } catch (statError) {
    primaryError = statError;
  } finally {
    try {
      await handle.close();
    } catch (closeError) {
      if (primaryError === undefined) {
        primaryError = closeError;
      }
    }
  }

  if (primaryError !== undefined) {
    throw primaryError;
  }

  return wrote;
}

/**
 * Writes text atomically via a temporary sibling file and rename (explicit overwrite).
 */
export async function atomicWriteText(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await ensureDir(dir);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);

  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o644 });
    await rename(tmpPath, filePath);
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch {
      // Ignore cleanup failures if temp file was never created or already moved.
    }
    throw error;
  }
}

export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  await atomicWriteText(filePath, serialized);
}

/**
 * Safely writes a file without clobbering existing destinations unless overwrite is explicitly true.
 */
export async function safeWriteText(
  filePath: string,
  content: string,
  options: { readonly overwrite?: boolean } = {},
): Promise<boolean> {
  if (options.overwrite === true) {
    await atomicWriteText(filePath, content);
    return true;
  }
  return createFileExclusive(filePath, content);
}

export async function readValidatedJson<T>(
  filePath: string,
  schema: ZodType<T, unknown>,
): Promise<T> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    throw new StorageCorruptionError(
      filePath,
      `Failed to read JSON file "${filePath}".`,
      error,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new StorageCorruptionError(
      filePath,
      `Corrupted JSON syntax in "${filePath}". Fix or restore the file before continuing.`,
      error,
    );
  }

  const result = schema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new StorageCorruptionError(
      filePath,
      `Schema validation failed for "${filePath}": ${issues}`,
      result.error,
    );
  }

  return result.data;
}
