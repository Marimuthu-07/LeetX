import path from 'node:path';
import type { DirectoryLayout, WorkspaceConfig } from '../config/schema.js';
import {
  CONFIG_FILE_NAME,
  DEFAULT_PROBLEM_ID_PAD_WIDTH,
  LANGUAGES_FILE_NAME,
  LEETX_DIR_NAME,
  STATE_FILE_NAME,
} from '../config/defaults.js';
import { InvalidIdentifierError, LeetxError } from '../core/errors.js';

const CANONICAL_APPROACH_NAME_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_RAW_APPROACH_INPUT_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9 _-]*[a-zA-Z0-9]$|^[a-zA-Z0-9]$/;
const SAFE_ENTRY_FILE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function getLeetxDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, LEETX_DIR_NAME);
}

export function getConfigPath(workspaceRoot: string): string {
  return path.join(getLeetxDir(workspaceRoot), CONFIG_FILE_NAME);
}

export function getLanguagesPath(workspaceRoot: string): string {
  return path.join(getLeetxDir(workspaceRoot), LANGUAGES_FILE_NAME);
}

export function getStatePath(workspaceRoot: string): string {
  return path.join(getLeetxDir(workspaceRoot), STATE_FILE_NAME);
}

export function getProblemsRootDir(workspaceRoot: string, config: WorkspaceConfig): string {
  return path.resolve(workspaceRoot, config.directories.problemsDir);
}

export function slugify(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  return normalized || 'problem';
}

/**
 * Validates and derives a canonical problem slug for problem creation.
 * Rejects empty titles/slugs, path separators, traversal segments, and inputs
 * whose normalized slug would be empty (unlike slugify(), which falls back to "problem").
 */
export function validateProblemSlugInput(options: {
  readonly id: number;
  readonly title?: string | undefined;
  readonly slug?: string | undefined;
}): { readonly title: string; readonly slug: string } {
  if (options.slug !== undefined) {
    const rawSlug = options.slug;
    const trimmedSlug = rawSlug.trim();
    if (!trimmedSlug) {
      throw new InvalidIdentifierError('problem slug', rawSlug, 'Slug cannot be empty.');
    }
    if (
      trimmedSlug === '.' ||
      trimmedSlug === '..' ||
      trimmedSlug.includes('/') ||
      trimmedSlug.includes('\\') ||
      trimmedSlug.includes('\0') ||
      trimmedSlug.includes('.')
    ) {
      throw new InvalidIdentifierError(
        'problem slug',
        rawSlug,
        'Path separators, dots, and traversal segments are not allowed.',
      );
    }
    if (!SAFE_RAW_APPROACH_INPUT_REGEX.test(trimmedSlug)) {
      throw new InvalidIdentifierError(
        'problem slug',
        rawSlug,
        'Use only letters, digits, spaces, underscores, or single hyphens.',
      );
    }
    const normalizedSlug = trimmedSlug.toLowerCase().replace(/[\s_]+/g, '-');
    if (!CANONICAL_APPROACH_NAME_REGEX.test(normalizedSlug)) {
      throw new InvalidIdentifierError(
        'problem slug',
        rawSlug,
        'Must resolve to lowercase alphanumeric segments separated by single hyphens.',
      );
    }
    const title = options.title !== undefined ? options.title.trim() : `Problem ${options.id}`;
    if (!title) {
      throw new InvalidIdentifierError('problem title', options.title ?? '', 'Title cannot be empty.');
    }
    return { title, slug: normalizedSlug };
  }

  if (options.title !== undefined) {
    const trimmedTitle = options.title.trim();
    if (!trimmedTitle) {
      throw new InvalidIdentifierError('problem title', options.title, 'Title cannot be empty.');
    }
    const normalizedSlug = trimmedTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!normalizedSlug || !CANONICAL_APPROACH_NAME_REGEX.test(normalizedSlug)) {
      throw new InvalidIdentifierError(
        'problem title',
        options.title,
        'Title must contain at least one ASCII letter or digit to derive a directory slug.',
      );
    }
    return { title: trimmedTitle, slug: normalizedSlug };
  }

  return {
    title: `Problem ${options.id}`,
    slug: `problem-${options.id}`,
  };
}

/**
 * Validates an approach identifier strictly, permitting only safe case/space/underscore
 * normalization (e.g. "Brute Force" or "hash_map" -> "brute-force" / "hash-map").
 * Rejects empty strings, `.`, `..`, path separators, dots, and unsafe characters.
 */
export function validateApproachName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) {
    throw new InvalidIdentifierError('approach', rawName, 'Name cannot be empty.');
  }

  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    trimmed.includes('.')
  ) {
    throw new InvalidIdentifierError(
      'approach',
      rawName,
      'Path separators, dots, and traversal segments are not allowed.',
    );
  }

  if (!SAFE_RAW_APPROACH_INPUT_REGEX.test(trimmed)) {
    throw new InvalidIdentifierError(
      'approach',
      rawName,
      'Use only letters, digits, spaces, underscores, or single hyphens.',
    );
  }

  const normalized = trimmed.toLowerCase().replace(/[\s_]+/g, '-');
  if (!CANONICAL_APPROACH_NAME_REGEX.test(normalized)) {
    throw new InvalidIdentifierError(
      'approach',
      rawName,
      'Must resolve to lowercase alphanumeric segments separated by single hyphens (e.g. "brute-force").',
    );
  }

  return normalized;
}

export function formatProblemDirName(
  id: number,
  slug: string,
  padWidth = DEFAULT_PROBLEM_ID_PAD_WIDTH,
): string {
  const padded = String(id).padStart(padWidth, '0');
  return `${padded}-${slugify(slug)}`;
}

export function formatValidatedProblemDirName(
  id: number,
  canonicalSlug: string,
  padWidth = DEFAULT_PROBLEM_ID_PAD_WIDTH,
): string {
  if (!CANONICAL_APPROACH_NAME_REGEX.test(canonicalSlug)) {
    throw new InvalidIdentifierError(
      'problem slug',
      canonicalSlug,
      'Must be lowercase alphanumeric segments separated by single hyphens.',
    );
  }
  const padded = String(id).padStart(padWidth, '0');
  return `${padded}-${canonicalSlug}`;
}

export function resolveProblemSubdirs(
  problemDir: string,
  layout: DirectoryLayout,
): {
  readonly approachesDir: string;
  readonly submissionsDir: string;
  readonly testsDir: string;
} {
  return {
    approachesDir: path.join(problemDir, layout.approachesDir),
    submissionsDir: path.join(problemDir, layout.submissionsDir),
    testsDir: path.join(problemDir, layout.testsDir),
  };
}

export function resolveApproachDir(approachesDir: string, approachName: string): string {
  return path.join(approachesDir, validateApproachName(approachName));
}

export function resolveApproachLanguageDir(
  approachesDir: string,
  approachName: string,
  languageId: string,
): string {
  return path.join(resolveApproachDir(approachesDir, approachName), languageId);
}

export function resolveSubmissionLanguageDir(submissionsDir: string, languageId: string): string {
  return path.join(submissionsDir, languageId);
}

/**
 * Validates that a solution entry filename is a single safe filename inside a language
 * directory. Rejects empty strings, leading/trailing whitespace, control characters,
 * null bytes, path separators, traversal segments, drive prefixes, and absolute paths
 * without silently normalizing malicious input.
 */
export function validateEntryFileName(rawEntryFile: string): string {
  if (typeof rawEntryFile !== 'string' || rawEntryFile.length === 0) {
    throw new LeetxError('UNSAFE_PATH', 'Solution entryFile cannot be empty.');
  }
  if (rawEntryFile !== rawEntryFile.trim()) {
    throw new LeetxError(
      'UNSAFE_PATH',
      `Solution entryFile "${rawEntryFile}" must not have leading or trailing whitespace.`,
    );
  }
  if (/[\x00-\x1f\x7f]/.test(rawEntryFile)) {
    throw new LeetxError(
      'UNSAFE_PATH',
      'Solution entryFile contains invalid control or null characters.',
    );
  }
  if (rawEntryFile.includes('/') || rawEntryFile.includes('\\')) {
    throw new LeetxError(
      'UNSAFE_PATH',
      `Solution entryFile "${rawEntryFile}" must be a single filename without path separators.`,
    );
  }
  if (rawEntryFile === '.' || rawEntryFile === '..' || rawEntryFile.includes('..')) {
    throw new LeetxError(
      'UNSAFE_PATH',
      `Solution entryFile "${rawEntryFile}" must not contain traversal segments.`,
    );
  }
  if (
    path.isAbsolute(rawEntryFile) ||
    path.posix.isAbsolute(rawEntryFile) ||
    path.win32.isAbsolute(rawEntryFile) ||
    rawEntryFile.includes(':')
  ) {
    throw new LeetxError(
      'UNSAFE_PATH',
      `Solution entryFile "${rawEntryFile}" must be a relative filename, not an absolute path.`,
    );
  }
  if (
    path.basename(rawEntryFile) !== rawEntryFile ||
    path.posix.basename(rawEntryFile) !== rawEntryFile ||
    path.win32.basename(rawEntryFile) !== rawEntryFile ||
    !SAFE_ENTRY_FILE_REGEX.test(rawEntryFile)
  ) {
    throw new LeetxError(
      'UNSAFE_PATH',
      `Solution entryFile "${rawEntryFile}" is not a valid filename.`,
    );
  }
  return rawEntryFile;
}

export function isValidEntryFileName(rawEntryFile: string): boolean {
  try {
    validateEntryFileName(rawEntryFile);
    return true;
  } catch {
    return false;
  }
}
