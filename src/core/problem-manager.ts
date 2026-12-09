import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  CURRENT_SCHEMA_VERSION,
  NOTES_FILE_NAME,
  README_FILE_NAME,
} from '../config/defaults.js';
import {
  ProblemMetadataSchema,
  type ApproachMetadata,
  type Difficulty,
  type ProblemMetadata,
  type ProblemStatus,
  type SubmissionManifestEntry,
  type WorkspaceConfig,
  type WorkspaceState,
} from '../config/schema.js';
import {
  atomicWriteText,
  createDirExclusive,
  createFileExclusive,
  ensureDir,
  pathExists,
  safeWriteText,
} from '../storage/atomic-fs.js';
import type { StorageBackend, StoredProblemRecord } from '../storage/storage.interface.js';
import { renderProblemNotes } from '../templates/notes.template.js';
import { renderProblemReadme } from '../templates/readme.template.js';
import {
  formatValidatedProblemDirName,
  getProblemsRootDir,
  resolveProblemSubdirs,
  validateProblemSlugInput,
} from '../utils/paths.js';
import { ConflictError, ProblemNotFoundError, runRollback } from './errors.js';

export interface PickProblemInput {
  readonly id: number;
  readonly title?: string | undefined;
  readonly slug?: string | undefined;
  readonly difficulty?: Difficulty | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly constraints?: readonly string[] | undefined;
  readonly description?: string | undefined;
  readonly url?: string | undefined;
}

export interface PickProblemResult {
  readonly created: boolean;
  readonly problemDir: string;
  readonly metadata: ProblemMetadata;
  readonly filesCreated: readonly string[];
}

export interface ListProblemsFilter {
  readonly difficulty?: Difficulty | undefined;
  readonly status?: ProblemStatus | undefined;
  readonly tag?: string | undefined;
}

export interface ListProblemsResult {
  readonly activeProblemId: number | null;
  readonly problems: readonly StoredProblemRecord[];
}

export interface ProblemDetails {
  readonly problemDir: string;
  readonly metadata: ProblemMetadata;
  readonly readmePath: string;
  readonly notesPath: string;
  readonly approachesDir: string;
  readonly submissionsDir: string;
  readonly testsDir: string;
  readonly approaches: readonly ApproachMetadata[];
  readonly submissions: readonly SubmissionManifestEntry[];
  readonly exampleTestCount: number;
  readonly customTestCount: number;
  readonly isActive: boolean;
}

export interface WorkspaceStatusSummary {
  readonly config: WorkspaceConfig;
  readonly state: WorkspaceState;
  readonly totalProblems: number;
  readonly byStatus: Readonly<Record<ProblemStatus, number>>;
  readonly byDifficulty: Readonly<Record<Difficulty, number>>;
  readonly activeProblem?: ProblemDetails | undefined;
}

export class ProblemManager {
  private readonly workspaceRoot: string;
  private readonly storage: StorageBackend;
  private readonly removeDir: (dirPath: string) => Promise<void>;
  private readonly resolveSubdirs: typeof resolveProblemSubdirs;

  constructor(
    workspaceRoot: string,
    storage: StorageBackend,
    options?: {
      readonly removeDir?: ((dirPath: string) => Promise<void>) | undefined;
      readonly resolveSubdirs?: typeof resolveProblemSubdirs | undefined;
    },
  ) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.storage = storage;
    this.removeDir =
      options?.removeDir ?? ((dirPath) => rm(dirPath, { recursive: true, force: true }));
    this.resolveSubdirs = options?.resolveSubdirs ?? resolveProblemSubdirs;
  }

  async resolveProblem(identifier: number | string): Promise<StoredProblemRecord> {
    const config = await this.storage.readConfig();
    const problemsRoot = getProblemsRootDir(this.workspaceRoot, config);
    const allProblems = await this.storage.listProblems(problemsRoot);

    const asNumber = typeof identifier === 'number' ? identifier : Number(identifier);
    if (Number.isInteger(asNumber) && asNumber > 0) {
      const byId = allProblems.find((p) => p.metadata.id === asNumber);
      if (byId) {
        return byId;
      }
    }

    const needle = String(identifier).trim().toLowerCase();
    const bySlug = allProblems.find(
      (p) => p.metadata.slug.toLowerCase() === needle || p.metadata.frontendId.toLowerCase() === needle,
    );
    if (bySlug) {
      return bySlug;
    }

    throw new ProblemNotFoundError(identifier);
  }

  async pickProblem(input: PickProblemInput): Promise<PickProblemResult> {
    if (!Number.isInteger(input.id) || input.id <= 0) {
      throw new ConflictError(`Problem ID must be a positive integer, received "${input.id}".`);
    }

    const config = await this.storage.readConfig();
    const state = await this.storage.readState();
    const problemsRoot = getProblemsRootDir(this.workspaceRoot, config);
    const existing = await this.storage.listProblems(problemsRoot);
    const match = existing.find((item) => item.metadata.id === input.id);

    const now = new Date().toISOString();

    if (match) {
      await this.storage.writeState({
        ...state,
        activeProblemId: match.metadata.id,
        activeApproach: match.metadata.activeApproach,
        updatedAt: now,
      });

      return {
        created: false,
        problemDir: match.problemDir,
        metadata: match.metadata,
        filesCreated: [],
      };
    }

    const { title, slug } = validateProblemSlugInput({
      id: input.id,
      title: input.title,
      slug: input.slug,
    });
    const dirName = formatValidatedProblemDirName(input.id, slug, config.problemIdPadWidth);
    const problemDir = path.join(problemsRoot, dirName);

    if (path.dirname(problemDir) !== problemsRoot) {
      throw new ConflictError(`Unsafe problem directory "${problemDir}".`);
    }

    // Check for unrecognized/malformed directories with the same ID prefix before creating.
    const paddedPrefix = `${String(input.id).padStart(config.problemIdPadWidth, '0')}-`;
    if (await pathExists(problemsRoot)) {
      const entries = await readdir(problemsRoot, { withFileTypes: true });
      const collidingEntry = entries.find(
        (entry) => entry.name === dirName || entry.name.startsWith(paddedPrefix),
      );
      if (collidingEntry) {
        throw new ConflictError(
          `Problem directory "${path.join(problemsRoot, collidingEntry.name)}" already exists on disk (possibly malformed or missing problem.json). Refusing to overwrite or reuse it.`,
        );
      }
    }

    const metadata: ProblemMetadata = ProblemMetadataSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      id: input.id,
      frontendId: String(input.id),
      slug,
      title,
      difficulty: input.difficulty ?? 'medium',
      tags: input.tags ? [...input.tags] : [],
      source: {
        provider: 'local',
        url: input.url,
        isPaidOnly: false,
      },
      constraints: input.constraints ? [...input.constraints] : [],
      starterSnippets: {},
      status: 'unstarted',
      activeApproach: null,
      revision: {
        count: 0,
        confidence: null,
        lastReviewedAt: null,
        dueAt: null,
      },
      createdAt: now,
      updatedAt: now,
    });

    const createdDir = await createDirExclusive(problemDir);
    if (!createdDir) {
      throw new ConflictError(
        `Problem directory "${problemDir}" already exists. Refusing to overwrite or reuse it.`,
      );
    }

    const filesCreated: string[] = [];

    try {
      const subdirs = this.resolveSubdirs(problemDir, config.directories);
      await ensureDir(subdirs.approachesDir);
      await ensureDir(subdirs.submissionsDir);
      await ensureDir(subdirs.testsDir);

      await this.storage.writeProblem(problemDir, metadata);
      filesCreated.push(path.join(problemDir, 'problem.json'));

      const readmePath = path.join(problemDir, README_FILE_NAME);
      if (await createFileExclusive(readmePath, renderProblemReadme(metadata, input.description))) {
        filesCreated.push(readmePath);
      }

      const notesPath = path.join(problemDir, NOTES_FILE_NAME);
      if (await createFileExclusive(notesPath, renderProblemNotes(metadata))) {
        filesCreated.push(notesPath);
      }

      await this.storage.writeTestCases(subdirs.testsDir, 'examples', {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        cases: [],
      });
      filesCreated.push(path.join(subdirs.testsDir, 'examples.json'));

      await this.storage.writeState({
        ...state,
        activeProblemId: metadata.id,
        activeApproach: null,
        updatedAt: now,
      });
    } catch (error) {
      // Safe rollback of newly created directory since createDirExclusive proved it did not exist.
      await runRollback('Problem creation', error, [
        {
          step: 'remove created problem directory',
          resource: problemDir,
          run: () => this.removeDir(problemDir),
        },
      ]);
    }

    return {
      created: true,
      problemDir,
      metadata,
      filesCreated,
    };
  }

  async listProblems(filter: ListProblemsFilter = {}): Promise<ListProblemsResult> {
    const config = await this.storage.readConfig();
    const state = await this.storage.readState();
    const problemsRoot = getProblemsRootDir(this.workspaceRoot, config);
    const allProblems = await this.storage.listProblems(problemsRoot);

    const filtered = allProblems.filter(({ metadata }) => {
      if (filter.difficulty && metadata.difficulty !== filter.difficulty) {
        return false;
      }
      if (filter.status && metadata.status !== filter.status) {
        return false;
      }
      if (filter.tag) {
        const needle = filter.tag.toLowerCase();
        if (!metadata.tags.some((t) => t.toLowerCase() === needle)) {
          return false;
        }
      }
      return true;
    });

    return {
      activeProblemId: state.activeProblemId,
      problems: filtered,
    };
  }

  async getProblemDetails(identifier: number | string): Promise<ProblemDetails> {
    const config = await this.storage.readConfig();
    const state = await this.storage.readState();
    const { problemDir, metadata } = await this.resolveProblem(identifier);
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);

    const approaches = await this.storage.listApproaches(subdirs.approachesDir);
    const manifest = await this.storage.readSubmissionManifest(subdirs.submissionsDir);
    const examples = await this.storage.readTestCases(subdirs.testsDir, 'examples');
    const custom = await this.storage.readTestCases(subdirs.testsDir, 'custom');

    return {
      problemDir,
      metadata,
      readmePath: path.join(problemDir, README_FILE_NAME),
      notesPath: path.join(problemDir, NOTES_FILE_NAME),
      approachesDir: subdirs.approachesDir,
      submissionsDir: subdirs.submissionsDir,
      testsDir: subdirs.testsDir,
      approaches: approaches.map((a) => a.metadata),
      submissions: Object.values(manifest.entries),
      exampleTestCount: examples.cases.length,
      customTestCount: custom.cases.length,
      isActive: state.activeProblemId === metadata.id,
    };
  }

  async getWorkspaceStatus(): Promise<WorkspaceStatusSummary> {
    const config = await this.storage.readConfig();
    const state = await this.storage.readState();
    const problemsRoot = getProblemsRootDir(this.workspaceRoot, config);
    const allProblems = await this.storage.listProblems(problemsRoot);

    const byStatus: Record<ProblemStatus, number> = {
      unstarted: 0,
      in_progress: 0,
      solved: 0,
      revisit: 0,
    };
    const byDifficulty: Record<Difficulty, number> = {
      easy: 0,
      medium: 0,
      hard: 0,
    };

    for (const { metadata } of allProblems) {
      byStatus[metadata.status] += 1;
      byDifficulty[metadata.difficulty] += 1;
    }

    let activeProblem: ProblemDetails | undefined;
    if (state.activeProblemId !== null) {
      try {
        activeProblem = await this.getProblemDetails(state.activeProblemId);
      } catch (error) {
        if (!(error instanceof ProblemNotFoundError)) {
          throw error;
        }
      }
    }

    return {
      config,
      state,
      totalProblems: allProblems.length,
      byStatus,
      byDifficulty,
      activeProblem,
    };
  }

  async getNotesPath(
    identifier?: number | string,
  ): Promise<{ problem: ProblemMetadata; notesPath: string }> {
    const resolvedId = await this.resolveIdentifierOrActive(identifier);
    const { problemDir, metadata } = await this.resolveProblem(resolvedId);
    const notesPath = path.join(problemDir, NOTES_FILE_NAME);
    if (!(await pathExists(notesPath))) {
      await safeWriteText(notesPath, renderProblemNotes(metadata));
    }
    return { problem: metadata, notesPath };
  }

  async readNotes(
    identifier?: number | string,
  ): Promise<{ problem: ProblemMetadata; notesPath: string; content: string }> {
    const { problem, notesPath } = await this.getNotesPath(identifier);
    const content = await readFile(notesPath, 'utf8');
    return { problem, notesPath, content };
  }

  async appendNote(
    identifier: number | string | undefined,
    noteText: string,
  ): Promise<{ problem: ProblemMetadata; notesPath: string }> {
    const trimmed = noteText.trim();
    if (!trimmed) {
      throw new ConflictError('Note text cannot be empty.');
    }

    const { problem, notesPath, content } = await this.readNotes(identifier);
    const timestamp = new Date().toISOString().slice(0, 10);
    const separator = content.endsWith('\n') ? '' : '\n';
    const updated = `${content}${separator}- [${timestamp}] ${trimmed}\n`;
    await atomicWriteText(notesPath, updated);

    return { problem, notesPath };
  }

  async resolveProblemOrActive(identifier?: number | string): Promise<StoredProblemRecord> {
    const resolvedId = await this.resolveIdentifierOrActive(identifier);
    return this.resolveProblem(resolvedId);
  }

  private async resolveIdentifierOrActive(identifier?: number | string): Promise<number | string> {
    if (identifier !== undefined) {
      return identifier;
    }
    const state = await this.storage.readState();
    if (state.activeProblemId === null) {
      throw new ConflictError(
        'No active problem selected. Pass a problem ID or run "leetx pick <id>" first.',
      );
    }
    return state.activeProblemId;
  }
}
