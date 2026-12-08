import { lstat, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  APPROACH_FILE_NAME,
  CURRENT_SCHEMA_VERSION,
  SUBMISSION_MANIFEST_FILE_NAME,
} from '../config/defaults.js';
import {
  ApproachMetadataSchema,
  SubmissionManifestSchema,
  type ApproachMetadata,
  type ProblemMetadata,
  type SubmissionManifestEntry,
} from '../config/schema.js';
import {
  renderStarterTemplateWithInfo,
  resolveLanguageDescriptor,
  type LanguageDescriptor,
} from '../languages/catalog.js';
import { createFileExclusive, ensureDir, pathExists } from '../storage/atomic-fs.js';
import type { StorageBackend } from '../storage/storage.interface.js';
import {
  resolveApproachDir,
  resolveApproachLanguageDir,
  resolveProblemSubdirs,
  validateApproachName,
} from '../utils/paths.js';
import {
  ApproachNotFoundError,
  ConflictError,
  LeetxError,
  UnsupportedLanguageError,
} from './errors.js';
import type { ProblemManager } from './problem-manager.js';

export interface AddApproachInput {
  readonly problemIdentifier: number | string;
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly summary?: string | undefined;
  readonly pattern?: string | undefined;
  readonly timeComplexity?: string | undefined;
  readonly spaceComplexity?: string | undefined;
  readonly language?: string | undefined;
  readonly activate?: boolean | undefined;
}

export interface AddApproachResult {
  readonly createdApproach: boolean;
  readonly addedLanguage: string;
  readonly approachDir: string;
  readonly solutionFilePath: string;
  readonly approach: ApproachMetadata;
  readonly problem: ProblemMetadata;
  readonly starterNote?: string | undefined;
}

export interface RemoveApproachResult {
  readonly removedName: string;
  readonly nextActiveApproach: string | null;
  readonly staleSubmissionLanguages: readonly string[];
}

export interface ResolveSolutionInput {
  readonly problemIdentifier?: number | string | undefined;
  readonly approachName?: string | undefined;
  readonly language?: string | undefined;
  readonly createLanguageIfMissing?: boolean | undefined;
}

export interface ResolvedSolutionFile {
  readonly problemDir: string;
  readonly problem: ProblemMetadata;
  readonly approachDir: string;
  readonly approach: ApproachMetadata;
  readonly language: LanguageDescriptor;
  readonly filePath: string;
  readonly created: boolean;
  readonly starterNote?: string | undefined;
}

export interface CompareLanguageSummary {
  readonly languageId: string;
  readonly entryFile: string;
  readonly status: 'stub' | 'wip' | 'passing' | 'submitted';
  readonly isSubmitted: boolean;
  readonly isStaleSubmission: boolean;
  readonly lastTestedAt?: string | undefined;
  readonly lastRunSummary?: {
    readonly passed: number;
    readonly total: number;
    readonly maxDurationMs: number;
  } | undefined;
}

export interface CompareApproachRow {
  readonly name: string;
  readonly displayName: string;
  readonly isActive: boolean;
  readonly pattern?: string | undefined;
  readonly complexity?: {
    readonly time: string;
    readonly space: string;
    readonly notes?: string | undefined;
  } | undefined;
  readonly isSubmissionCandidate: boolean;
  readonly mistakesCount: number;
  readonly languages: readonly CompareLanguageSummary[];
}

export interface CompareApproachesReport {
  readonly problem: {
    readonly id: number;
    readonly frontendId: string;
    readonly title: string;
    readonly difficulty: string;
    readonly status: string;
    readonly activeApproach: string | null;
  };
  readonly approaches: readonly CompareApproachRow[];
}

export class ApproachManager {
  private readonly storage: StorageBackend;
  private readonly problemManager: ProblemManager;

  constructor(storage: StorageBackend, problemManager: ProblemManager) {
    this.storage = storage;
    this.problemManager = problemManager;
  }

  async addApproach(input: AddApproachInput): Promise<AddApproachResult> {
    const config = await this.storage.readConfig();
    const state = await this.storage.readState();
    const { problemDir, metadata: problem } = await this.problemManager.resolveProblem(
      input.problemIdentifier,
    );

    const normalizedName = validateApproachName(input.name);
    const rawLang = input.language ?? config.defaultLanguage;
    const descriptor = resolveLanguageDescriptor(rawLang);
    if (!descriptor) {
      throw new UnsupportedLanguageError(rawLang);
    }

    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const approachDir = resolveApproachDir(subdirs.approachesDir, normalizedName);
    const langDir = resolveApproachLanguageDir(
      subdirs.approachesDir,
      normalizedName,
      descriptor.id,
    );
    const solutionFilePath = path.join(langDir, descriptor.defaultEntryFile);
    const approachJsonPath = path.join(approachDir, APPROACH_FILE_NAME);

    const approachExists = await pathExists(approachJsonPath);
    const now = new Date().toISOString();

    if (approachExists) {
      const existing = await this.storage.readApproach(approachDir);
      if (existing.languages[descriptor.id]) {
        throw new ConflictError(
          `Solution for approach "${normalizedName}" in "${descriptor.id}" already exists at "${solutionFilePath}". Existing solutions are never overwritten.`,
        );
      }

      await ensureDir(langDir);
      const starter = renderStarterTemplateWithInfo(descriptor, {
        problemId: problem.id,
        problemTitle: problem.title,
        approachName: normalizedName,
        starterSnippet: problem.starterSnippets[descriptor.id],
        signature: problem.signature,
      });

      const wrote = await createFileExclusive(solutionFilePath, starter.code);
      if (!wrote) {
        throw new ConflictError(
          `Refusing to overwrite existing solution file "${solutionFilePath}".`,
        );
      }

      const updatedApproach: ApproachMetadata = ApproachMetadataSchema.parse({
        ...existing,
        languages: {
          ...existing.languages,
          [descriptor.id]: {
            entryFile: descriptor.defaultEntryFile,
            status: 'stub',
            leetcodeAccepted: false,
          },
        },
        updatedAt: now,
      });

      let updatedProblem: ProblemMetadata;
      try {
        await this.storage.writeApproach(approachDir, updatedApproach);
        try {
          updatedProblem = await this.syncProblemAfterApproachChange(
            problemDir,
            problem,
            normalizedName,
            Boolean(input.activate),
            now,
          );
        } catch (error) {
          await this.storage.writeApproach(approachDir, existing).catch(() => {});
          throw error;
        }

        if (state.activeProblemId === problem.id) {
          try {
            await this.storage.writeState({
              ...state,
              activeApproach: updatedProblem.activeApproach,
              activeLanguage: descriptor.id,
              updatedAt: now,
            });
          } catch (error) {
            await this.storage.writeProblem(problemDir, problem).catch(() => {});
            await this.storage.writeApproach(approachDir, existing).catch(() => {});
            throw error;
          }
        }
      } catch (error) {
        await unlink(solutionFilePath).catch(() => {});
        throw error;
      }

      return {
        createdApproach: false,
        addedLanguage: descriptor.id,
        approachDir,
        solutionFilePath,
        approach: updatedApproach,
        problem: updatedProblem,
        starterNote: starter.fallbackNote,
      };
    }

    await ensureDir(langDir);
    const starter = renderStarterTemplateWithInfo(descriptor, {
      problemId: problem.id,
      problemTitle: problem.title,
      approachName: normalizedName,
      starterSnippet: problem.starterSnippets[descriptor.id],
      signature: problem.signature,
    });

    const wrote = await createFileExclusive(solutionFilePath, starter.code);
    if (!wrote) {
      throw new ConflictError(
        `Refusing to overwrite existing solution file "${solutionFilePath}".`,
      );
    }

    const complexity =
      input.timeComplexity || input.spaceComplexity
        ? {
            time: input.timeComplexity?.trim() || 'O(?)',
            space: input.spaceComplexity?.trim() || 'O(?)',
          }
        : undefined;

    const approach = ApproachMetadataSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      name: normalizedName,
      displayName: input.displayName?.trim() || input.name.trim(),
      summary: input.summary?.trim() ?? '',
      pattern: input.pattern?.trim() || undefined,
      complexity,
      languages: {
        [descriptor.id]: {
          entryFile: descriptor.defaultEntryFile,
          status: 'stub',
          leetcodeAccepted: false,
        },
      },
      mistakes: [],
      isSubmissionCandidate: false,
      createdAt: now,
      updatedAt: now,
    });

    let updatedProblem: ProblemMetadata;
    try {
      await this.storage.writeApproach(approachDir, approach);
      try {
        const shouldActivate = input.activate ?? problem.activeApproach === null;
        updatedProblem = await this.syncProblemAfterApproachChange(
          problemDir,
          problem,
          normalizedName,
          shouldActivate,
          now,
        );
      } catch (error) {
        await unlink(approachJsonPath).catch(() => {});
        throw error;
      }

      if (state.activeProblemId === problem.id) {
        try {
          await this.storage.writeState({
            ...state,
            activeApproach: updatedProblem.activeApproach,
            activeLanguage: descriptor.id,
            updatedAt: now,
          });
        } catch (error) {
          await this.storage.writeProblem(problemDir, problem).catch(() => {});
          await unlink(approachJsonPath).catch(() => {});
          throw error;
        }
      }
    } catch (error) {
      await unlink(solutionFilePath).catch(() => {});
      throw error;
    }

    return {
      createdApproach: true,
      addedLanguage: descriptor.id,
      approachDir,
      solutionFilePath,
      approach,
      problem: updatedProblem,
      starterNote: starter.fallbackNote,
    };
  }

  async listApproaches(problemIdentifier: number | string): Promise<{
    readonly problemDir: string;
    readonly problem: ProblemMetadata;
    readonly approaches: readonly {
      readonly approachDir: string;
      readonly metadata: ApproachMetadata;
    }[];
  }> {
    const config = await this.storage.readConfig();
    const { problemDir, metadata: problem } = await this.problemManager.resolveProblem(
      problemIdentifier,
    );
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const approaches = await this.storage.listApproaches(subdirs.approachesDir);

    return {
      problemDir,
      problem,
      approaches,
    };
  }

  async removeApproach(
    problemIdentifier: number | string,
    approachName: string,
  ): Promise<RemoveApproachResult> {
    const config = await this.storage.readConfig();
    const state = await this.storage.readState();
    const { problemDir, metadata: problem } = await this.problemManager.resolveProblem(
      problemIdentifier,
    );
    const validatedName = validateApproachName(approachName);
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const approachDir = resolveApproachDir(subdirs.approachesDir, validatedName);

    let targetStat;
    try {
      targetStat = await lstat(approachDir);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'ENOENT') {
        throw new ApproachNotFoundError(problem.id, validatedName);
      }
      throw error;
    }

    if (targetStat.isSymbolicLink()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to remove symlinked approach directory "${approachDir}".`,
      );
    }

    if (!(await pathExists(path.join(approachDir, APPROACH_FILE_NAME)))) {
      throw new ApproachNotFoundError(problem.id, validatedName);
    }

    const existingApproaches = await this.storage.listApproaches(subdirs.approachesDir);
    const remaining = existingApproaches.filter((a) => a.metadata.name !== validatedName);
    const now = new Date().toISOString();
    const nextActive =
      problem.activeApproach === validatedName
        ? (remaining[0]?.metadata.name ?? null)
        : problem.activeApproach;

    const updatedProblem: ProblemMetadata = {
      ...problem,
      activeApproach: nextActive,
      updatedAt: now,
    };

    const shouldUpdateState =
      state.activeProblemId === problem.id && state.activeApproach === validatedName;

    const previousManifest = await this.storage.readSubmissionManifest(subdirs.submissionsDir);
    const staleSubmissionLanguages: string[] = [];
    const updatedEntries: Record<string, SubmissionManifestEntry> = {};

    for (const [langId, entry] of Object.entries(previousManifest.entries)) {
      if (entry.approachName === validatedName && !entry.stale) {
        staleSubmissionLanguages.push(langId);
        updatedEntries[langId] = {
          ...entry,
          stale: true,
          staleReason: `Source approach "${validatedName}" was removed.`,
        };
      } else {
        updatedEntries[langId] = entry;
      }
    }

    const shouldUpdateManifest = staleSubmissionLanguages.length > 0;
    const updatedManifest = SubmissionManifestSchema.parse({
      ...previousManifest,
      entries: updatedEntries,
      updatedAt: now,
    });

    // Update metadata before recursive deletion so any deletion failure rolls back cleanly
    // without leaving dangling activeApproach references or unflagged stale manifests.
    await this.storage.writeProblem(problemDir, updatedProblem);

    if (shouldUpdateState) {
      try {
        await this.storage.writeState({
          ...state,
          activeApproach: nextActive,
          updatedAt: now,
        });
      } catch (error) {
        await this.storage.writeProblem(problemDir, problem).catch(() => {});
        throw error;
      }
    }

    if (shouldUpdateManifest) {
      try {
        await this.storage.writeSubmissionManifest(subdirs.submissionsDir, updatedManifest);
      } catch (error) {
        if (shouldUpdateState) {
          await this.storage.writeState(state).catch(() => {});
        }
        await this.storage.writeProblem(problemDir, problem).catch(() => {});
        throw error;
      }
    }

    try {
      await this.storage.removeApproachDir(subdirs.approachesDir, validatedName);
    } catch (error) {
      if (shouldUpdateManifest) {
        await this.storage
          .writeSubmissionManifest(subdirs.submissionsDir, previousManifest)
          .catch(() => {});
      }
      if (shouldUpdateState) {
        await this.storage.writeState(state).catch(() => {});
      }
      await this.storage.writeProblem(problemDir, problem).catch(() => {});
      throw error;
    }

    return {
      removedName: validatedName,
      nextActiveApproach: nextActive,
      staleSubmissionLanguages,
    };
  }

  /**
   * Explicitly updates workspace active problem, approach, and language in state.json.
   */
  async activateContext(problemId: number, approachName: string, languageId: string): Promise<void> {
    const state = await this.storage.readState();
    await this.storage.writeState({
      ...state,
      activeProblemId: problemId,
      activeApproach: approachName,
      activeLanguage: languageId,
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * Purely resolves the isolated solution file path for a problem/approach/language.
   * Does not mutate state.json so read-only queries (e.g. `edit --print-path`) and `promote`
   * do not silently alter the active workspace context; callers intending to switch context
   * must call `activateContext()` explicitly.
   */
  async resolveSolutionFile(input: ResolveSolutionInput): Promise<ResolvedSolutionFile> {
    const config = await this.storage.readConfig();
    const state = await this.storage.readState();

    const targetProblemId = input.problemIdentifier ?? state.activeProblemId;
    if (targetProblemId === null || targetProblemId === undefined) {
      throw new ConflictError(
        'No problem specified and no active problem selected. Pass a problem ID or run "leetx pick <id>".',
      );
    }

    const { problemDir, metadata: problem } = await this.problemManager.resolveProblem(
      targetProblemId,
    );
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);

    const rawApproach =
      input.approachName ??
      problem.activeApproach ??
      (state.activeProblemId === problem.id ? state.activeApproach : null);

    if (!rawApproach) {
      throw new ConflictError(
        `No approach specified and problem #${problem.id} has no active approach. Run "leetx approach ${problem.id} add --name <name>".`,
      );
    }

    const approachName = validateApproachName(rawApproach);
    const approachDir = resolveApproachDir(subdirs.approachesDir, approachName);
    if (!(await pathExists(path.join(approachDir, APPROACH_FILE_NAME)))) {
      throw new ApproachNotFoundError(problem.id, approachName);
    }

    const rawLang = input.language ?? state.activeLanguage ?? config.defaultLanguage;
    const descriptor = resolveLanguageDescriptor(rawLang);
    if (!descriptor) {
      throw new UnsupportedLanguageError(rawLang);
    }

    let approach = await this.storage.readApproach(approachDir);
    const existingLangState = approach.languages[descriptor.id];
    const langDir = resolveApproachLanguageDir(subdirs.approachesDir, approachName, descriptor.id);
    const entryFile = existingLangState?.entryFile ?? descriptor.defaultEntryFile;
    const filePath = path.join(langDir, entryFile);

    let created = false;
    let starterNote: string | undefined;
    const now = new Date().toISOString();

    if (!existingLangState || !(await pathExists(filePath))) {
      if (!input.createLanguageIfMissing) {
        throw new ConflictError(
          `Language "${descriptor.id}" has not been added to approach "${approachName}" for problem #${problem.id}. Run "leetx approach ${problem.id} add --name ${approachName} --lang ${descriptor.id}".`,
        );
      }

      await ensureDir(langDir);
      const starter = renderStarterTemplateWithInfo(descriptor, {
        problemId: problem.id,
        problemTitle: problem.title,
        approachName,
        starterSnippet: problem.starterSnippets[descriptor.id],
        signature: problem.signature,
      });
      starterNote = starter.fallbackNote;
      created = await createFileExclusive(filePath, starter.code);

      if (!existingLangState) {
        const updatedApproach = ApproachMetadataSchema.parse({
          ...approach,
          languages: {
            ...approach.languages,
            [descriptor.id]: {
              entryFile,
              status: 'stub',
              leetcodeAccepted: false,
            },
          },
          updatedAt: now,
        });
        try {
          await this.storage.writeApproach(approachDir, updatedApproach);
          approach = updatedApproach;
        } catch (error) {
          if (created) {
            await unlink(filePath).catch(() => {});
          }
          throw error;
        }
      }
    }

    return {
      problemDir,
      problem,
      approachDir,
      approach,
      language: descriptor,
      filePath,
      created,
      starterNote,
    };
  }

  /**
   * Produces a read-only side-by-side comparison of approaches for a problem.
   */
  async compareApproaches(
    problemIdentifier?: number | string,
    filterNames?: readonly string[],
  ): Promise<CompareApproachesReport> {
    const config = await this.storage.readConfig();
    const { problemDir, metadata: problem } = await this.problemManager.resolveProblemOrActive(
      problemIdentifier,
    );
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const allApproaches = await this.storage.listApproaches(subdirs.approachesDir);
    const manifest = await this.storage.readSubmissionManifest(subdirs.submissionsDir);

    const normalizedFilter = filterNames?.map((name) => validateApproachName(name));
    const selected = normalizedFilter
      ? allApproaches.filter((a) => normalizedFilter.includes(a.metadata.name))
      : allApproaches;

    const rows: CompareApproachRow[] = selected.map(({ metadata }) => {
      const languages: CompareLanguageSummary[] = Object.entries(metadata.languages)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([languageId, langState]) => {
          const manifestEntry = manifest.entries[languageId];
          const ownsSubmission =
            manifestEntry !== undefined && manifestEntry.approachName === metadata.name;
          return {
            languageId,
            entryFile: langState.entryFile,
            status: langState.status,
            isSubmitted: ownsSubmission && !manifestEntry.stale,
            isStaleSubmission: ownsSubmission && Boolean(manifestEntry.stale),
            lastTestedAt: langState.lastTestedAt,
            lastRunSummary: langState.lastRunSummary,
          };
        });

      return {
        name: metadata.name,
        displayName: metadata.displayName,
        isActive: problem.activeApproach === metadata.name,
        pattern: metadata.pattern,
        complexity: metadata.complexity,
        isSubmissionCandidate: metadata.isSubmissionCandidate,
        mistakesCount: metadata.mistakes.length,
        languages,
      };
    });

    return {
      problem: {
        id: problem.id,
        frontendId: problem.frontendId,
        title: problem.title,
        difficulty: problem.difficulty,
        status: problem.status,
        activeApproach: problem.activeApproach,
      },
      approaches: rows,
    };
  }

  private async syncProblemAfterApproachChange(
    problemDir: string,
    problem: ProblemMetadata,
    approachName: string,
    activate: boolean,
    now: string,
  ): Promise<ProblemMetadata> {
    const nextStatus = problem.status === 'unstarted' ? 'in_progress' : problem.status;
    const nextActive = activate || problem.activeApproach === null ? approachName : problem.activeApproach;

    const updated: ProblemMetadata = {
      ...problem,
      status: nextStatus,
      activeApproach: nextActive,
      updatedAt: now,
    };
    await this.storage.writeProblem(problemDir, updated);
    return updated;
  }
}
