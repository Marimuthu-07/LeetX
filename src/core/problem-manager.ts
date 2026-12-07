import path from 'node:path';
import {
  CURRENT_SCHEMA_VERSION,
  NOTES_FILE_NAME,
  README_FILE_NAME,
} from '../config/defaults.js';
import {
  ProblemMetadataSchema,
  type Difficulty,
  type ProblemMetadata,
  type ProblemStatus,
} from '../config/schema.js';
import { ensureDir, safeWriteText } from '../storage/atomic-fs.js';
import type { StorageBackend, StoredProblemRecord } from '../storage/storage.interface.js';
import { renderProblemNotes } from '../templates/notes.template.js';
import { renderProblemReadme } from '../templates/readme.template.js';
import {
  formatProblemDirName,
  getProblemsRootDir,
  resolveProblemSubdirs,
  slugify,
} from '../utils/paths.js';
import { ConflictError } from './errors.js';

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

export class ProblemManager {
  private readonly workspaceRoot: string;
  private readonly storage: StorageBackend;

  constructor(workspaceRoot: string, storage: StorageBackend) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.storage = storage;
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

    const title = input.title?.trim() || `Problem ${input.id}`;
    const slug = slugify(input.slug?.trim() || title);
    const dirName = formatProblemDirName(input.id, slug, config.problemIdPadWidth);
    const problemDir = path.join(problemsRoot, dirName);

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

    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    await ensureDir(problemDir);
    await ensureDir(subdirs.approachesDir);
    await ensureDir(subdirs.submissionsDir);
    await ensureDir(subdirs.testsDir);

    const filesCreated: string[] = [];

    await this.storage.writeProblem(problemDir, metadata);
    filesCreated.push(path.join(problemDir, 'problem.json'));

    const readmePath = path.join(problemDir, README_FILE_NAME);
    if (await safeWriteText(readmePath, renderProblemReadme(metadata, input.description))) {
      filesCreated.push(readmePath);
    }

    const notesPath = path.join(problemDir, NOTES_FILE_NAME);
    if (await safeWriteText(notesPath, renderProblemNotes(metadata))) {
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
}
