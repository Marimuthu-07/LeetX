import path from 'node:path';
import type { DirectoryLayout, WorkspaceConfig } from '../config/schema.js';
import {
  CONFIG_FILE_NAME,
  DEFAULT_PROBLEM_ID_PAD_WIDTH,
  LANGUAGES_FILE_NAME,
  LEETX_DIR_NAME,
  STATE_FILE_NAME,
} from '../config/defaults.js';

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

export function formatProblemDirName(
  id: number,
  slug: string,
  padWidth = DEFAULT_PROBLEM_ID_PAD_WIDTH,
): string {
  const padded = String(id).padStart(padWidth, '0');
  return `${padded}-${slugify(slug)}`;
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
