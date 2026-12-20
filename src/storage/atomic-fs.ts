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
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ZodType } from 'zod';
import {
  AtomicFileCleanupError,
  LeetxError,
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

/**
 * Parses and validates an already-read JSON string against a Zod schema without performing any I/O.
 * Throws `StorageCorruptionError` on malformed JSON or schema validation failure.
 */
export function parseValidatedJsonText<T>(
  raw: string,
  filePath: string,
  schema: ZodType<T, unknown>,
): T {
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

export async function readValidatedJson<T>(
  filePath: string,
  schema: ZodType<T, unknown>,
): Promise<T> {
  let raw: string;
  try {
    raw = await readRegularFileSafely(filePath, { expectedDir: path.dirname(filePath) });
  } catch (error) {
    if (error instanceof LeetxError && error.code === 'UNSAFE_PATH') {
      throw error;
    }
    throw new StorageCorruptionError(
      filePath,
      `Failed to read JSON file "${filePath}".`,
      error,
    );
  }

  return parseValidatedJsonText(raw, filePath, schema);
}

export interface FileStatLike {
  readonly dev?: number | bigint;
  readonly ino?: number | bigint;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export function isFileStatLike(value: unknown): value is FileStatLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as FileStatLike).isFile === 'function' &&
    typeof (value as FileStatLike).isDirectory === 'function' &&
    typeof (value as FileStatLike).isSymbolicLink === 'function'
  );
}

/**
 * Validates via `lstat` (and `realpath` when using the default filesystem) that `filePath` is
 * strictly contained inside `expectedDir`, is not a symbolic link, and is a regular file.
 * Throws `LeetxError('UNSAFE_PATH', ...)` on unsafe paths or non-regular targets, and returns
 * `false` when `filePath` does not exist (`ENOENT`).
 */
export async function verifyRegularFileTarget(
  filePath: string,
  expectedDir: string,
  options?: {
    readonly lstatFn?: ((targetPath: string) => Promise<unknown>) | undefined;
  },
): Promise<{ readonly exists: false } | { readonly exists: true; readonly stat: unknown }> {
  const resolvedDir = path.resolve(expectedDir);
  const resolvedTarget = path.resolve(filePath);
  if (path.dirname(resolvedTarget) !== resolvedDir) {
    throw new LeetxError(
      'UNSAFE_PATH',
      `Refusing to access solution path "${resolvedTarget}" outside "${resolvedDir}".`,
    );
  }

  const lstatFn = options?.lstatFn ?? lstat;
  let dirExists = true;
  let dirStat: unknown;
  try {
    dirStat = await lstatFn(resolvedDir);
  } catch (error) {
    if (!isEnoentError(error)) {
      throw error;
    }
    dirExists = false;
  }

  if (dirExists && isFileStatLike(dirStat)) {
    if (dirStat.isSymbolicLink()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to access symlinked language directory "${resolvedDir}".`,
      );
    }
    if (!dirStat.isDirectory()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Expected language directory "${resolvedDir}" to be a directory.`,
      );
    }
  }

  let targetStat: unknown;
  try {
    targetStat = await lstatFn(resolvedTarget);
  } catch (error) {
    if (isEnoentError(error)) {
      return { exists: false };
    }
    throw error;
  }

  if (isFileStatLike(targetStat)) {
    if (targetStat.isSymbolicLink()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to use symlinked solution file "${resolvedTarget}".`,
      );
    }
    if (!targetStat.isFile()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to use non-regular solution file "${resolvedTarget}".`,
      );
    }
  }

  if (lstatFn === lstat) {
    const [realDir, realTarget] = await Promise.all([
      realpath(resolvedDir),
      realpath(resolvedTarget),
    ]);
    if (
      path.dirname(realTarget) !== realDir ||
      path.basename(realTarget) !== path.basename(resolvedTarget)
    ) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Resolved solution path "${realTarget}" escapes language directory "${realDir}".`,
      );
    }
  }

  return { exists: true, stat: targetStat };
}

/**
 * Safely reads a regular UTF-8 file using `lstat`, `O_NOFOLLOW` (where supported), and `fstat`
 * inode verification on the open descriptor to mitigate symlink/TOCTOU races and reject
 * directories, sockets, FIFOs, devices, and symbolic links.
 */
export async function readRegularFileSafely(
  filePath: string,
  options?: {
    readonly expectedDir?: string | undefined;
  },
): Promise<string> {
  const resolvedTarget = path.resolve(filePath);
  let resolvedDir: string | undefined;

  if (options?.expectedDir !== undefined) {
    resolvedDir = path.resolve(options.expectedDir);
    if (path.dirname(resolvedTarget) !== resolvedDir) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to read path "${resolvedTarget}" outside "${resolvedDir}".`,
      );
    }
    const dirStat = await lstat(resolvedDir);
    if (dirStat.isSymbolicLink()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to read from symlinked directory "${resolvedDir}".`,
      );
    }
    if (!dirStat.isDirectory()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Expected directory "${resolvedDir}" is not a directory.`,
      );
    }
  }

  const targetLstat = await lstat(resolvedTarget);
  if (targetLstat.isSymbolicLink()) {
    throw new LeetxError(
      'UNSAFE_PATH',
      `Refusing to read symlinked solution file "${resolvedTarget}".`,
    );
  }
  if (!targetLstat.isFile()) {
    throw new LeetxError(
      'UNSAFE_PATH',
      `Refusing to read non-regular solution file "${resolvedTarget}".`,
    );
  }

  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const flags = fsConstants.O_RDONLY | noFollowFlag;

  let handle;
  try {
    handle = await open(resolvedTarget, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ELOOP') {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to read symlinked solution file "${resolvedTarget}".`,
      );
    }
    if (code === 'EISDIR') {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to read directory "${resolvedTarget}" as a solution file.`,
      );
    }
    throw error;
  }

  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to read non-regular solution file "${resolvedTarget}".`,
      );
    }
    if (
      targetLstat.ino !== 0 &&
      (fdStat.dev !== targetLstat.dev || fdStat.ino !== targetLstat.ino)
    ) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Solution file "${resolvedTarget}" changed unexpectedly during read.`,
      );
    }

    if (resolvedDir !== undefined) {
      const [realDir, realTarget] = await Promise.all([
        realpath(resolvedDir),
        realpath(resolvedTarget),
      ]);
      if (
        path.dirname(realTarget) !== realDir ||
        path.basename(realTarget) !== path.basename(resolvedTarget)
      ) {
        throw new LeetxError(
          'UNSAFE_PATH',
          `Resolved solution path "${realTarget}" escapes directory "${realDir}".`,
        );
      }
    }

    return await handle.readFile({ encoding: 'utf8' });
  } finally {
    await handle.close();
  }
}

export async function readOptionalRegularFileSafely(
  filePath: string,
  expectedDir: string,
): Promise<string | null> {
  const checked = await verifyRegularFileTarget(filePath, expectedDir);
  if (!checked.exists) {
    return null;
  }
  try {
    return await readRegularFileSafely(filePath, { expectedDir });
  } catch (error) {
    if (isEnoentError(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Validates using `lstat` and `realpath` that `dirPath` is lexically contained within
 * `expectedBaseDir` and that every traversed path segment under `expectedBaseDir` is a real
 * directory rather than a symbolic link. Note: pathname checks cannot eliminate external
 * concurrent filesystem races (TOCTOU) between validation and subsequent operations.
 */
export async function verifyContainedDirectory(
  dirPath: string,
  expectedBaseDir: string,
  options?: {
    readonly allowMissing?: boolean | undefined;
    readonly allowBaseSymlink?: boolean | undefined;
  },
): Promise<{ readonly exists: boolean; readonly realBase: string; readonly realDir?: string }> {
  const resolvedBase = path.resolve(expectedBaseDir);
  const resolvedDir = path.resolve(dirPath);
  const rel = path.relative(resolvedBase, resolvedDir);

  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new LeetxError(
      'UNSAFE_PATH',
      `Refusing to access directory "${resolvedDir}" outside "${resolvedBase}".`,
    );
  }

  let baseStat: Awaited<ReturnType<typeof lstat>>;
  try {
    baseStat = options?.allowBaseSymlink ? await stat(resolvedBase) : await lstat(resolvedBase);
  } catch (error) {
    if (isEnoentError(error) && options?.allowMissing) {
      return { exists: false, realBase: resolvedBase };
    }
    throw error;
  }

  if (!options?.allowBaseSymlink && baseStat.isSymbolicLink()) {
    throw new LeetxError(
      'UNSAFE_PATH',
      `Refusing to access symlinked directory "${resolvedBase}".`,
    );
  }
  if (!baseStat.isDirectory()) {
    throw new LeetxError(
      'UNSAFE_PATH',
      `Expected directory "${resolvedBase}" is not a directory.`,
    );
  }

  const realBase = await realpath(resolvedBase);
  if (rel === '') {
    return { exists: true, realBase, realDir: realBase };
  }

  const segments = rel.split(path.sep).filter((segment) => segment.length > 0);
  let current = resolvedBase;
  let expectedReal = realBase;

  for (const segment of segments) {
    current = path.join(current, segment);
    expectedReal = path.join(expectedReal, segment);

    let segStat: Awaited<ReturnType<typeof lstat>>;
    try {
      segStat = await lstat(current);
    } catch (error) {
      if (isEnoentError(error) && options?.allowMissing) {
        return { exists: false, realBase };
      }
      throw error;
    }

    if (segStat.isSymbolicLink()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to access symlinked directory "${current}".`,
      );
    }
    if (!segStat.isDirectory()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Expected directory "${current}" is not a directory.`,
      );
    }

    const realCurrent = await realpath(current);
    if (realCurrent !== expectedReal) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Resolved directory "${realCurrent}" escapes expected directory "${realBase}".`,
      );
    }
  }

  return { exists: true, realBase, realDir: expectedReal };
}
