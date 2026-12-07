import { constants as fsConstants } from 'node:fs';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ZodType, ZodTypeDef } from 'zod';
import { StorageCorruptionError } from '../core/errors.js';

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
 * Writes text atomically via a temporary sibling file and rename.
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
 * Safely writes a file only if it does not already exist, unless overwrite is explicitly allowed.
 */
export async function safeWriteText(
  filePath: string,
  content: string,
  options: { readonly overwrite?: boolean } = {},
): Promise<boolean> {
  if (!options.overwrite && (await pathExists(filePath))) {
    return false;
  }
  await atomicWriteText(filePath, content);
  return true;
}

export async function readValidatedJson<T>(
  filePath: string,
  schema: ZodType<T, ZodTypeDef, unknown>,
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
