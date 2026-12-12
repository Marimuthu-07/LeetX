import { AsyncLocalStorage } from 'node:async_hooks';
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
import {
  AtomicFileCleanupError,
  StorageCorruptionError,
  type AtomicCleanupFailure,
} from '../core/errors.js';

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

export interface AtomicWriteTextOps {
  readonly ensureParentDir: (dirPath: string) => Promise<void>;
  readonly writeFile: (
    filePath: string,
    content: string,
    options: { readonly encoding: BufferEncoding; readonly mode: number },
  ) => Promise<void>;
  readonly rename: (oldPath: string, newPath: string) => Promise<void>;
  readonly unlink: (filePath: string) => Promise<void>;
}

const DEFAULT_EXCLUSIVE_FILE_OPS: ExclusiveFileOps = {
  ensureParentDir: ensureDir,
  openExclusive: (filePath: string) => open(filePath, 'wx', 0o644),
  lstatPath: (filePath: string) => lstat(filePath),
  unlinkPath: (filePath: string) => unlink(filePath),
};

const DEFAULT_ATOMIC_WRITE_TEXT_OPS: AtomicWriteTextOps = {
  ensureParentDir: ensureDir,
  writeFile: (filePath, content, options) => writeFile(filePath, content, options),
  rename: (oldPath, newPath) => rename(oldPath, newPath),
  unlink: (filePath) => unlink(filePath),
};

interface WorkspaceLockFrame {
  active: boolean;
  tail: Promise<void>;
}

const inProcessLocks = new Map<string, Promise<void>>();
const heldWorkspaceFrames = new AsyncLocalStorage<ReadonlyMap<string, WorkspaceLockFrame>>();

function runSerializedInFrame<T>(frame: WorkspaceLockFrame, fn: () => Promise<T>): Promise<T> {
  const previous = frame.tail;
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const nextTail = previous.then(() => current);
  frame.tail = nextTail;

  return (async () => {
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  })();
}

async function runWithFrameCleanup<T>(
  frame: WorkspaceLockFrame,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } finally {
    frame.active = false;
    try {
      await frame.tail;
    } catch {
      // Child operations propagate their own rejections; never mask the outer outcome.
    }
  }
}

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

/**
 * Coordinates workspace-level problem creation and setup mutations using `withInProcessLock`.
 * Tracks per-frame child FIFO serialization inside `AsyncLocalStorage` so sequential nested
 * operations (e.g. `SetupManager.applySetup() -> ProblemManager.pickProblem()`) do not
 * deadlock, while parallel siblings spawned inside one lock-owning context still serialize.
 */
export async function withWorkspaceLock<T>(workspaceRoot: string, fn: () => Promise<T>): Promise<T> {
  const lockKey = `workspace:${await resolveRealLockKey(workspaceRoot)}`;
  const parentFrames = heldWorkspaceFrames.getStore();
  const parentFrame = parentFrames?.get(lockKey);

  if (parentFrame?.active) {
    return runSerializedInFrame(parentFrame, () => {
      const childFrame: WorkspaceLockFrame = { active: true, tail: Promise.resolve() };
      const childMap = new Map(parentFrames);
      childMap.set(lockKey, childFrame);
      return runWithFrameCleanup(childFrame, () => heldWorkspaceFrames.run(childMap, fn));
    });
  }

  return withInProcessLock(lockKey, () => {
    const rootFrame: WorkspaceLockFrame = { active: true, tail: Promise.resolve() };
    const nextMap = new Map(parentFrames);
    nextMap.set(lockKey, rootFrame);
    return runWithFrameCleanup(rootFrame, () => heldWorkspaceFrames.run(nextMap, fn));
  });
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
 * unlinking, closes the handle reliably, and throws AtomicFileCleanupError if any non-ENOENT
 * cleanup step fails alongside the original write/stat error.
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
  const cleanupFailures: AtomicCleanupFailure[] = [];

  try {
    const createdStat = await handle.stat();
    try {
      await handle.writeFile(content, { encoding: 'utf8' });
      wrote = true;
    } catch (writeError) {
      primaryError = writeError;
      let currentStat:
        | {
            readonly dev: number | bigint;
            readonly ino: number | bigint;
            isSymbolicLink(): boolean;
          }
        | undefined;
      try {
        currentStat = await ops.lstatPath(filePath);
      } catch (lstatError) {
        if (!isEnoentError(lstatError)) {
          cleanupFailures.push({ step: 'inspect partial file', error: lstatError });
        }
      }

      if (
        currentStat !== undefined &&
        !currentStat.isSymbolicLink() &&
        createdStat.ino !== 0 &&
        createdStat.ino !== 0n &&
        currentStat.dev === createdStat.dev &&
        currentStat.ino === createdStat.ino
      ) {
        try {
          await ops.unlinkPath(filePath);
        } catch (unlinkError) {
          if (!isEnoentError(unlinkError)) {
            cleanupFailures.push({ step: 'unlink partial file', error: unlinkError });
          }
        }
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
      } else {
        cleanupFailures.push({ step: 'close file handle', error: closeError });
      }
    }
  }

  if (primaryError !== undefined) {
    if (cleanupFailures.length > 0) {
      throw new AtomicFileCleanupError({
        operation: 'Exclusive file creation',
        filePath,
        originalError: primaryError,
        cleanupFailures,
      });
    }
    throw primaryError;
  }

  return wrote;
}

/**
 * Writes text atomically via a temporary sibling file and rename (explicit overwrite).
 * Ignores ENOENT during temporary-file cleanup, and throws AtomicFileCleanupError if unlinking
 * the temporary file fails for any other reason.
 */
export async function atomicWriteText(
  filePath: string,
  content: string,
  ops: Partial<AtomicWriteTextOps> = {},
): Promise<void> {
  const ensureParentDirFn = ops.ensureParentDir ?? DEFAULT_ATOMIC_WRITE_TEXT_OPS.ensureParentDir;
  const writeFileFn = ops.writeFile ?? DEFAULT_ATOMIC_WRITE_TEXT_OPS.writeFile;
  const renameFn = ops.rename ?? DEFAULT_ATOMIC_WRITE_TEXT_OPS.rename;
  const unlinkFn = ops.unlink ?? DEFAULT_ATOMIC_WRITE_TEXT_OPS.unlink;

  const dir = path.dirname(filePath);
  await ensureParentDirFn(dir);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);

  try {
    await writeFileFn(tmpPath, content, { encoding: 'utf8', mode: 0o644 });
    await renameFn(tmpPath, filePath);
  } catch (error) {
    try {
      await unlinkFn(tmpPath);
    } catch (unlinkError) {
      if (!isEnoentError(unlinkError)) {
        throw new AtomicFileCleanupError({
          operation: 'Atomic file write',
          filePath: tmpPath,
          originalError: error,
          cleanupFailures: [{ step: 'unlink temporary file', error: unlinkError }],
        });
      }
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
