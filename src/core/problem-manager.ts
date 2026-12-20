import { randomUUID } from 'node:crypto';
import { readdir, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  CURRENT_SCHEMA_VERSION,
  EXAMPLES_TEST_FILE_NAME,
  NOTES_FILE_NAME,
  PROBLEM_FILE_NAME,
  README_FILE_NAME,
  REMOTE_DESCRIPTION_FILE_NAME,
  REMOTE_EXAMPLES_BASELINE_FILE_NAME,
} from '../config/defaults.js';
import {
  DifficultySchema,
  IsoTimestampSchema,
  ProblemMetadataSchema,
  ProblemSignatureSchema,
  TestCaseSchema,
  TestSuiteFileSchema,
  type ApproachMetadata,
  type Difficulty,
  type ProblemMetadata,
  type ProblemStatus,
  type SubmissionManifestEntry,
  type TestCaseInput,
  type TestSuiteFile,
  type WorkspaceConfig,
  type WorkspaceState,
} from '../config/schema.js';
import type { ProblemDetail } from '../providers/provider.interface.js';
import {
  atomicWriteJson,
  atomicWriteText,
  createDirExclusive,
  createFileExclusive,
  ensureDir,
  isEnoentError,
  pathExists,
  pathExistsStrict,
  readOptionalRegularFileSafely,
  readRegularFileSafely,
  removeIgnoringEnoent,
  safeWriteText,
  verifyContainedDirectory,
  verifyRegularFileTarget,
  withWorkspaceLock,
} from '../storage/atomic-fs.js';
import { assertProblemDirectoryIdConsistent } from '../storage/json-storage.js';
import type { StorageBackend, StoredProblemRecord } from '../storage/storage.interface.js';
import { renderProblemNotes } from '../templates/notes.template.js';
import { renderProblemReadme, renderRemoteDescription } from '../templates/readme.template.js';
import {
  formatValidatedProblemDirName,
  getProblemsRootDir,
  resolveProblemSubdirs,
  validateProblemSlugInput,
} from '../utils/paths.js';
import {
  AmbiguousProblemError,
  ConfigValidationError,
  ConflictError,
  InvalidIdentifierError,
  ProblemNotFoundError,
  StorageCorruptionError,
  type ProblemIdentityCandidate,
  type RollbackStep,
  runRollback,
} from './errors.js';

const QUALIFIED_PREFIX_REGEX = /^[a-z0-9][a-z0-9_-]*$/;
const POSITIVE_INT_STRING_REGEX = /^[1-9]\d*$/;

function toIdentityCandidates(records: readonly StoredProblemRecord[]): ProblemIdentityCandidate[] {
  return records.map((record) => ({
    workspaceId: record.metadata.id,
    provider: record.metadata.source.provider,
    frontendId: record.metadata.frontendId,
    slug: record.metadata.slug,
  }));
}

function deduplicateByDir(records: readonly StoredProblemRecord[]): StoredProblemRecord[] {
  const byDir = new Map<string, StoredProblemRecord>();
  for (const record of records) {
    if (!byDir.has(record.problemDir)) {
      byDir.set(record.problemDir, record);
    }
  }
  return Array.from(byDir.values());
}

function finalizeUniqueMatch(
  identifier: string | number,
  matches: readonly StoredProblemRecord[],
): StoredProblemRecord {
  const unique = deduplicateByDir(matches);
  if (unique.length === 0) {
    throw new ProblemNotFoundError(identifier);
  }
  if (unique.length > 1) {
    throw new AmbiguousProblemError(identifier, toIdentityCandidates(unique));
  }
  return unique[0]!;
}

async function restoreTextFileOrRemove(
  filePath: string,
  expectedDir: string,
  expectedBaseDir: string,
  previousContent: string | null,
  unlinkFn: (target: string) => Promise<void>,
  options?: { readonly allowBaseSymlink?: boolean | undefined },
): Promise<void> {
  await verifyContainedDirectory(expectedDir, expectedBaseDir, {
    allowMissing: previousContent === null,
    allowBaseSymlink: options?.allowBaseSymlink ?? false,
  });
  const targetCheck = await verifyRegularFileTarget(filePath, expectedDir);
  if (previousContent !== null) {
    await atomicWriteText(filePath, previousContent);
  } else if (targetCheck.exists) {
    await removeIgnoringEnoent(unlinkFn, filePath);
  }
}

function formatSafeCleanupTag(error: unknown): string {
  if (typeof error !== 'object' || error === null) {
    return typeof error;
  }
  const candidate = error as { name?: unknown; code?: unknown };
  const parts: string[] = [];
  if (
    typeof candidate.name === 'string' &&
    /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(candidate.name)
  ) {
    parts.push(candidate.name);
  }
  if (
    typeof candidate.code === 'string' &&
    /^[A-Z][A-Z0-9_]{0,31}$/.test(candidate.code)
  ) {
    parts.push(`code=${candidate.code}`);
  }
  return parts.length > 0 ? parts.join(' ') : 'Error';
}

const RemoteExampleBaselineEntrySchema = z.object({
  remoteId: z.string().min(1),
  localId: z.string().min(1),
  testCase: TestCaseSchema,
  deletedByUser: z.boolean().optional(),
});

const RemoteExamplesBaselineSchema = z.object({
  schemaVersion: z.literal(CURRENT_SCHEMA_VERSION).default(CURRENT_SCHEMA_VERSION),
  entries: z.array(RemoteExampleBaselineEntrySchema).default([]),
});

type RemoteExampleBaselineEntry = z.infer<typeof RemoteExampleBaselineEntrySchema>;
type RemoteExamplesBaselineFile = z.infer<typeof RemoteExamplesBaselineSchema>;

function parseOptionalExamplesSuite(
  raw: string | null,
  filePath: string,
): TestSuiteFile {
  if (raw === null) {
    return { schemaVersion: CURRENT_SCHEMA_VERSION, cases: [] };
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
  const result = TestSuiteFileSchema.safeParse(parsed);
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

function parseOptionalRemoteExamplesBaseline(
  raw: string | null,
  filePath: string,
): RemoteExamplesBaselineFile | null {
  if (raw === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new StorageCorruptionError(filePath, 'Invalid JSON in remote examples baseline.', error);
  }
  const result = RemoteExamplesBaselineSchema.safeParse(parsed);
  if (!result.success) {
    throw new StorageCorruptionError(
      filePath,
      result.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; '),
      result.error,
    );
  }
  return result.data;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, idx) => deepEqualJson(item, b[idx]));
  }
  if (
    typeof a === 'object' &&
    a !== null &&
    typeof b === 'object' &&
    b !== null
  ) {
    const recordA = a as Record<string, unknown>;
    const recordB = b as Record<string, unknown>;
    const keysA = Object.keys(recordA).filter((k) => recordA[k] !== undefined);
    const keysB = Object.keys(recordB).filter((k) => recordB[k] !== undefined);
    if (keysA.length !== keysB.length) {
      return false;
    }
    return keysA.every(
      (key) => Object.prototype.hasOwnProperty.call(recordB, key) && deepEqualJson(recordA[key], recordB[key]),
    );
  }
  return false;
}

function areTestCasesEquivalentIgnoringId(a: TestCaseInput, b: TestCaseInput): boolean {
  return (
    (a.name ?? undefined) === (b.name ?? undefined) &&
    a.comparisonMode === b.comparisonMode &&
    deepEqualJson(a.args, b.args) &&
    deepEqualJson(a.expected, b.expected)
  );
}

function areTestCasesEquivalent(a: TestCaseInput, b: TestCaseInput): boolean {
  return a.id === b.id && areTestCasesEquivalentIgnoringId(a, b);
}

function areTestSuitesEquivalent(a: TestSuiteFile, b: TestSuiteFile): boolean {
  return (
    (a.lastCaseNumber ?? undefined) === (b.lastCaseNumber ?? undefined) &&
    a.cases.length === b.cases.length &&
    a.cases.every((item, idx) => areTestCasesEquivalent(item, b.cases[idx]!))
  );
}

function getMaxExampleSequence(cases: readonly TestCaseInput[]): number {
  let maxSeq = 0;
  for (const testCase of cases) {
    const match = /^ex-(\d+)$/.exec(testCase.id);
    if (match?.[1]) {
      const seq = Number(match[1]);
      if (Number.isSafeInteger(seq) && seq > maxSeq) {
        maxSeq = seq;
      }
    }
  }
  return maxSeq;
}

function mergeRemoteExamplesSuite(
  prevSuite: TestSuiteFile,
  prevBaseline: RemoteExamplesBaselineFile | null,
  incomingRaw: readonly TestCaseInput[],
): {
  readonly nextSuite: TestSuiteFile;
  readonly nextBaseline: RemoteExamplesBaselineFile;
  readonly changed: boolean;
} {
  const incoming = incomingRaw.map((ex) => TestCaseSchema.parse({ ...ex }));
  const prevHighWater = Math.max(prevSuite.lastCaseNumber ?? 0, getMaxExampleSequence(prevSuite.cases));

  if (prevSuite.cases.length === 0 && (prevBaseline === null || prevBaseline.entries.length === 0)) {
    const nextHighWater = Math.max(prevHighWater, getMaxExampleSequence(incoming));
    const nextSuite = TestSuiteFileSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      lastCaseNumber: nextHighWater,
      cases: incoming,
    });
    const nextBaseline = RemoteExamplesBaselineSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      entries: incoming.map((tc) => ({ remoteId: tc.id, localId: tc.id, testCase: tc })),
    });
    return {
      nextSuite,
      nextBaseline,
      changed: !areTestSuitesEquivalent(prevSuite, nextSuite),
    };
  }

  const incomingByRemoteId = new Map(incoming.map((tc) => [tc.id, tc]));
  const baselineEntries = prevBaseline?.entries ?? [];
  const baselineByLocalId = new Map<string, RemoteExampleBaselineEntry>();
  for (const entry of baselineEntries) {
    baselineByLocalId.set(entry.localId, entry);
  }

  const prevLocalIds = new Set(prevSuite.cases.map((c) => c.id));
  const handledRemoteIds = new Set<string>();
  const usedLocalIds = new Set<string>();
  const nextCases: TestCaseInput[] = [];
  const nextBaselineEntries: RemoteExampleBaselineEntry[] = [];

  if (prevBaseline === null) {
    const matchedRemoteByPrevIndex = new Map<number, TestCaseInput>();

    prevSuite.cases.forEach((prevCase, index) => {
      const sameIdRemote = incomingByRemoteId.get(prevCase.id);
      if (
        sameIdRemote &&
        !handledRemoteIds.has(sameIdRemote.id) &&
        areTestCasesEquivalentIgnoringId(prevCase, sameIdRemote)
      ) {
        matchedRemoteByPrevIndex.set(index, sameIdRemote);
        handledRemoteIds.add(sameIdRemote.id);
      }
    });

    prevSuite.cases.forEach((prevCase, index) => {
      if (matchedRemoteByPrevIndex.has(index)) {
        return;
      }
      const equivalentRemote = incoming.find(
        (remoteCase) =>
          !handledRemoteIds.has(remoteCase.id) &&
          areTestCasesEquivalentIgnoringId(prevCase, remoteCase),
      );
      if (equivalentRemote) {
        matchedRemoteByPrevIndex.set(index, equivalentRemote);
        handledRemoteIds.add(equivalentRemote.id);
      }
    });

    prevSuite.cases.forEach((prevCase, index) => {
      nextCases.push(prevCase);
      usedLocalIds.add(prevCase.id);
      const matchedRemote = matchedRemoteByPrevIndex.get(index);
      if (matchedRemote) {
        nextBaselineEntries.push({
          remoteId: matchedRemote.id,
          localId: prevCase.id,
          testCase: prevCase,
        });
      }
    });
  } else {
    for (const prevCase of prevSuite.cases) {
      const baseline = baselineByLocalId.get(prevCase.id);
      if (baseline && !baseline.deletedByUser && areTestCasesEquivalent(prevCase, baseline.testCase)) {
        handledRemoteIds.add(baseline.remoteId);
        const updatedIncoming = incomingByRemoteId.get(baseline.remoteId);
        if (updatedIncoming) {
          const nextCase = TestCaseSchema.parse({ ...updatedIncoming, id: prevCase.id });
          nextCases.push(nextCase);
          usedLocalIds.add(nextCase.id);
          nextBaselineEntries.push({
            remoteId: baseline.remoteId,
            localId: nextCase.id,
            testCase: nextCase,
          });
        }
        continue;
      }

      nextCases.push(prevCase);
      usedLocalIds.add(prevCase.id);
      if (baseline) {
        handledRemoteIds.add(baseline.remoteId);
        nextBaselineEntries.push(baseline);
      }
    }
  }

  for (const entry of baselineEntries) {
    if (!handledRemoteIds.has(entry.remoteId) && !prevLocalIds.has(entry.localId)) {
      handledRemoteIds.add(entry.remoteId);
      if (incomingByRemoteId.has(entry.remoteId)) {
        nextBaselineEntries.push({
          remoteId: entry.remoteId,
          localId: entry.localId,
          testCase: entry.testCase,
          deletedByUser: true,
        });
      }
    }
  }

  let nextSeq = prevHighWater;
  for (const remoteCase of incoming) {
    if (handledRemoteIds.has(remoteCase.id)) {
      continue;
    }
    handledRemoteIds.add(remoteCase.id);
    let localId = remoteCase.id;
    if (usedLocalIds.has(localId)) {
      do {
        nextSeq += 1;
        localId = `ex-${nextSeq}`;
      } while (usedLocalIds.has(localId));
    }
    const nextCase = TestCaseSchema.parse({ ...remoteCase, id: localId });
    nextCases.push(nextCase);
    usedLocalIds.add(localId);
    nextBaselineEntries.push({
      remoteId: remoteCase.id,
      localId,
      testCase: nextCase,
    });
  }

  const nextHighWater = Math.max(prevHighWater, nextSeq, getMaxExampleSequence(nextCases));
  const nextSuite = TestSuiteFileSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    lastCaseNumber: nextHighWater,
    cases: nextCases,
  });
  const nextBaseline = RemoteExamplesBaselineSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    entries: nextBaselineEntries,
  });

  return {
    nextSuite,
    nextBaseline,
    changed: !areTestSuitesEquivalent(prevSuite, nextSuite),
  };
}

const VerifiedHydrationExampleSchema = TestCaseSchema.refine(
  (item) => item.expected !== undefined,
  'Example expected output must not be undefined.',
);

const HydratableProblemDetailSchema = z
  .object({
    id: ProblemMetadataSchema.shape.id,
    frontendId: ProblemMetadataSchema.shape.frontendId,
    slug: ProblemMetadataSchema.shape.slug,
    title: z.string().trim().min(1),
    difficulty: DifficultySchema,
    tags: z.array(z.string().min(1)),
    isPaidOnly: z.boolean(),
    descriptionMarkdown: z.string().trim().min(1),
    constraints: z.array(z.string().min(1)).min(1),
    examples: z.array(VerifiedHydrationExampleSchema).min(1),
    signature: ProblemSignatureSchema.optional(),
    starterSnippets: ProblemMetadataSchema.shape.starterSnippets,
    url: z.string().url().optional(),
  })
  .strict();

export interface HydrateRemoteProblemInput {
  readonly provider: string;
  readonly externalId: string;
  readonly detail: ProblemDetail;
  readonly fetchedAt?: string | undefined;
  readonly activate?: boolean | undefined;
}

export interface HydrateRemoteProblemResult {
  readonly created: boolean;
  readonly workspaceId: number;
  readonly problemDir: string;
  readonly metadata: ProblemMetadata;
  readonly updatedFields: readonly string[];
  readonly warnings?: readonly string[] | undefined;
}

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
  private readonly renamePath: (oldPath: string, newPath: string) => Promise<void>;
  private readonly unlinkFile: (filePath: string) => Promise<void>;
  private readonly generateStagingToken: () => string;

  constructor(
    workspaceRoot: string,
    storage: StorageBackend,
    options?: {
      readonly removeDir?: ((dirPath: string) => Promise<void>) | undefined;
      readonly resolveSubdirs?: typeof resolveProblemSubdirs | undefined;
      readonly renamePath?: ((oldPath: string, newPath: string) => Promise<void>) | undefined;
      readonly unlinkFile?: ((filePath: string) => Promise<void>) | undefined;
      readonly generateStagingToken?: (() => string) | undefined;
    },
  ) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.storage = storage;
    this.removeDir =
      options?.removeDir ?? ((dirPath) => rm(dirPath, { recursive: true, force: true }));
    this.resolveSubdirs = options?.resolveSubdirs ?? resolveProblemSubdirs;
    this.renamePath = options?.renamePath ?? rename;
    this.unlinkFile = options?.unlinkFile ?? unlink;
    this.generateStagingToken = options?.generateStagingToken ?? (() => randomUUID());
  }

  async resolveProblem(identifier: number | string): Promise<StoredProblemRecord> {
    const config = await this.storage.readConfig();
    const problemsRoot = getProblemsRootDir(this.workspaceRoot, config);
    const allProblems = await this.storage.listProblems(problemsRoot);

    if (typeof identifier === 'number') {
      if (Number.isSafeInteger(identifier) && identifier > 0) {
        const byId = allProblems.filter((p) => p.metadata.id === identifier);
        return finalizeUniqueMatch(identifier, byId);
      }
      throw new ProblemNotFoundError(identifier);
    }

    const trimmed = identifier.trim();
    if (trimmed.length === 0) {
      throw new ProblemNotFoundError(identifier);
    }

    if (trimmed.includes(':')) {
      const colonIndex = trimmed.indexOf(':');
      const rawPrefix = trimmed.slice(0, colonIndex).trim().toLowerCase();
      const rawKey = trimmed.slice(colonIndex + 1).trim();

      if (
        rawPrefix.length === 0 ||
        !QUALIFIED_PREFIX_REGEX.test(rawPrefix) ||
        rawKey.length === 0 ||
        rawKey.includes(':') ||
        /[\0/\\]/.test(rawKey)
      ) {
        throw new InvalidIdentifierError(
          'problem',
          identifier,
          'Qualified problem identifier must follow "<scope>:<id-or-slug>" (e.g. "workspace:1" or "leetcode:two-sum").',
        );
      }

      if (rawPrefix === 'workspace') {
        if (!POSITIVE_INT_STRING_REGEX.test(rawKey)) {
          throw new InvalidIdentifierError(
            'problem',
            identifier,
            'Workspace-qualified identifier must use a positive integer ID (e.g. "workspace:1").',
          );
        }
        const workspaceId = Number(rawKey);
        if (!Number.isSafeInteger(workspaceId) || workspaceId <= 0) {
          throw new InvalidIdentifierError(
            'problem',
            identifier,
            'Workspace-qualified identifier must be a positive safe integer.',
          );
        }
        const byWorkspaceId = allProblems.filter((p) => p.metadata.id === workspaceId);
        return finalizeUniqueMatch(identifier, byWorkspaceId);
      }

      const keyLower = rawKey.toLowerCase();
      const providerMatches = allProblems.filter((p) => {
        if (p.metadata.source.provider.trim().toLowerCase() !== rawPrefix) {
          return false;
        }
        return (
          p.metadata.source.externalId?.toLowerCase() === keyLower ||
          p.metadata.frontendId.toLowerCase() === keyLower ||
          p.metadata.slug.toLowerCase() === keyLower
        );
      });
      return finalizeUniqueMatch(identifier, providerMatches);
    }

    const asNumber = Number(trimmed);
    if (Number.isSafeInteger(asNumber) && asNumber > 0) {
      const byId = allProblems.filter((p) => p.metadata.id === asNumber);
      return finalizeUniqueMatch(identifier, byId);
    }

    const needle = trimmed.toLowerCase();
    const matches = allProblems.filter(
      (p) =>
        p.metadata.slug.toLowerCase() === needle ||
        p.metadata.frontendId.toLowerCase() === needle ||
        p.metadata.source.externalId?.toLowerCase() === needle,
    );
    return finalizeUniqueMatch(identifier, matches);
  }

  async pickProblem(input: PickProblemInput): Promise<PickProblemResult> {
    if (!Number.isInteger(input.id) || input.id <= 0) {
      throw new ConflictError(`Problem ID must be a positive integer, received "${input.id}".`);
    }

    return withWorkspaceLock(this.workspaceRoot, async () => {
      const config = await this.storage.readConfig();
      const state = await this.storage.readState();
      const problemsRoot = getProblemsRootDir(this.workspaceRoot, config);
      const existing = await this.storage.listProblems(problemsRoot);
      const match = existing.find((item) => item.metadata.id === input.id);

      const now = new Date().toISOString();

      if (match) {
        assertProblemDirectoryIdConsistent(match.problemDir, match.metadata);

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
    });
  }

  /**
   * Atomically creates or refreshes a remote provider problem in the workspace using
   * provider-scoped deduplication (`(source.provider, source.externalId)` with legacy slug
   * fallback) while preserving approaches, submissions, notes, custom tests, and user files.
   */
  async hydrateRemoteProblem(
    input: HydrateRemoteProblemInput,
  ): Promise<HydrateRemoteProblemResult> {
    const providerId = input.provider.trim().toLowerCase();
    if (
      providerId.length === 0 ||
      !QUALIFIED_PREFIX_REGEX.test(providerId) ||
      providerId === 'local' ||
      providerId === 'workspace'
    ) {
      throw new InvalidIdentifierError(
        'provider',
        input.provider,
        'Remote hydration requires a non-local, non-workspace canonical provider ID.',
      );
    }

    const externalId = input.externalId.trim();
    if (externalId.length === 0) {
      throw new InvalidIdentifierError(
        'externalId',
        input.externalId,
        'Remote external problem ID cannot be empty.',
      );
    }

    const detailCheck = HydratableProblemDetailSchema.safeParse(input.detail);
    if (!detailCheck.success) {
      const firstIssue = detailCheck.error.issues[0];
      const issuePath = firstIssue?.path.length ? firstIssue.path.map(String).join('.') : 'root';
      throw new ConfigValidationError(
        `Invalid or incomplete ProblemDetail payload at "${issuePath}" (${firstIssue?.code ?? 'custom'}).`,
      );
    }
    const detail = detailCheck.data;

    let fetchedAt: string;
    if (input.fetchedAt !== undefined) {
      const tsCheck = IsoTimestampSchema.safeParse(input.fetchedAt);
      if (!tsCheck.success) {
        throw new ConfigValidationError('Invalid ISO timestamp supplied in fetchedAt.');
      }
      fetchedAt = tsCheck.data;
    } else {
      fetchedAt = new Date().toISOString();
    }

    const activate = input.activate !== false;

    return withWorkspaceLock(this.workspaceRoot, async () => {
      const config = await this.storage.readConfig();
      const state = await this.storage.readState();
      const problemsRoot = getProblemsRootDir(this.workspaceRoot, config);
      const allProblems = await this.storage.listProblems(problemsRoot);

      const resolution = this.resolveRemoteHydrationTarget(
        allProblems,
        providerId,
        externalId,
        detail.slug,
      );

      if (resolution.kind === 'update') {
        return this.updateExistingRemoteProblem({
          existing: resolution.existing,
          providerId,
          externalId,
          detail,
          fetchedAt,
          activate,
          config,
          state,
          problemsRoot,
        });
      }

      return this.createNewRemoteProblem({
        allProblems,
        providerId,
        externalId,
        detail,
        fetchedAt,
        activate,
        config,
        state,
        problemsRoot,
      });
    });
  }

  private resolveRemoteHydrationTarget(
    allProblems: readonly StoredProblemRecord[],
    providerId: string,
    externalId: string,
    slug: string,
  ): { readonly kind: 'create' } | { readonly kind: 'update'; readonly existing: StoredProblemRecord } {
    const providerRecords = allProblems.filter(
      (record) => record.metadata.source.provider.trim().toLowerCase() === providerId,
    );
    const primaryMatches = providerRecords.filter(
      (record) => record.metadata.source.externalId === externalId,
    );

    if (primaryMatches.length > 1) {
      throw new ConflictError(
        `Multiple workspace problems share provider "${providerId}" and external ID "${externalId}".`,
        'DUPLICATE_REMOTE_IDENTITY',
      );
    }

    const slugLower = slug.toLowerCase();
    const slugMatches = providerRecords.filter(
      (record) => record.metadata.slug.toLowerCase() === slugLower,
    );

    if (primaryMatches.length === 1) {
      const existing = primaryMatches[0]!;
      const conflictingSlug = slugMatches.find((m) => m.problemDir !== existing.problemDir);
      if (conflictingSlug) {
        throw new ConflictError(
          `Remote identity conflict: slug "${slug}" under provider "${providerId}" already belongs to workspace problem #${conflictingSlug.metadata.id}.`,
          'DUPLICATE_REMOTE_IDENTITY',
        );
      }
      return { kind: 'update', existing };
    }

    if (slugMatches.length > 1) {
      throw new ConflictError(
        `Multiple workspace problems share provider "${providerId}" and slug "${slug}".`,
        'DUPLICATE_REMOTE_IDENTITY',
      );
    }

    if (slugMatches.length === 1) {
      const candidate = slugMatches[0]!;
      if (
        candidate.metadata.source.externalId !== undefined &&
        candidate.metadata.source.externalId !== externalId
      ) {
        throw new ConflictError(
          `Remote identity conflict: slug "${slug}" under provider "${providerId}" is already bound to external ID "${candidate.metadata.source.externalId}".`,
          'DUPLICATE_REMOTE_IDENTITY',
        );
      }
      return { kind: 'update', existing: candidate };
    }

    return { kind: 'create' };
  }

  private async allocateWorkspaceIdForRemote(
    allProblems: readonly StoredProblemRecord[],
    problemsRoot: string,
    frontendId: string,
    slug: string,
    padWidth: number,
  ): Promise<{ readonly workspaceId: number; readonly dirName: string }> {
    const existingIds = new Set(allProblems.map((p) => p.metadata.id));
    const maxExistingId = allProblems.reduce((max, p) => Math.max(max, p.metadata.id), 0);

    const diskEntries = (await pathExists(problemsRoot))
      ? await readdir(problemsRoot, { withFileTypes: true })
      : [];

    const hasDiskCollision = (candidateId: number, dirName: string): boolean => {
      const paddedPrefix = `${String(candidateId).padStart(padWidth, '0')}-`;
      return diskEntries.some(
        (entry) => entry.name === dirName || entry.name.startsWith(paddedPrefix),
      );
    };

    if (POSITIVE_INT_STRING_REGEX.test(frontendId)) {
      const preferred = Number(frontendId);
      if (Number.isSafeInteger(preferred) && preferred > 0 && !existingIds.has(preferred)) {
        const preferredDir = formatValidatedProblemDirName(preferred, slug, padWidth);
        if (!hasDiskCollision(preferred, preferredDir)) {
          return { workspaceId: preferred, dirName: preferredDir };
        }
      }
    }

    if (maxExistingId >= Number.MAX_SAFE_INTEGER) {
      throw new ConflictError(
        'Cannot allocate workspace problem ID without exceeding Number.MAX_SAFE_INTEGER.',
        'WORKSPACE_ID_OVERFLOW',
      );
    }

    const allocatedId = maxExistingId + 1;
    if (!Number.isSafeInteger(allocatedId) || allocatedId <= 0) {
      throw new ConflictError(
        'Allocated workspace problem ID exceeds safe integer bounds.',
        'WORKSPACE_ID_OVERFLOW',
      );
    }

    const allocatedDir = formatValidatedProblemDirName(allocatedId, slug, padWidth);
    if (hasDiskCollision(allocatedId, allocatedDir)) {
      throw new ConflictError(
        `Problem directory for allocated ID #${allocatedId} collides with an existing directory on disk.`,
      );
    }

    return { workspaceId: allocatedId, dirName: allocatedDir };
  }

  private async createNewRemoteProblem(params: {
    readonly allProblems: readonly StoredProblemRecord[];
    readonly providerId: string;
    readonly externalId: string;
    readonly detail: z.infer<typeof HydratableProblemDetailSchema>;
    readonly fetchedAt: string;
    readonly activate: boolean;
    readonly config: WorkspaceConfig;
    readonly state: WorkspaceState;
    readonly problemsRoot: string;
  }): Promise<HydrateRemoteProblemResult> {
    const { workspaceId, dirName } = await this.allocateWorkspaceIdForRemote(
      params.allProblems,
      params.problemsRoot,
      params.detail.frontendId,
      params.detail.slug,
      params.config.problemIdPadWidth,
    );

    const targetDir = path.join(params.problemsRoot, dirName);
    if (path.dirname(targetDir) !== params.problemsRoot) {
      throw new ConflictError(`Unsafe problem directory "${targetDir}".`);
    }

    const now = new Date().toISOString();
    const metadata: ProblemMetadata = ProblemMetadataSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      id: workspaceId,
      frontendId: params.detail.frontendId,
      slug: params.detail.slug,
      title: params.detail.title,
      difficulty: params.detail.difficulty,
      tags: [...params.detail.tags],
      source: {
        provider: params.providerId,
        externalId: params.externalId,
        ...(params.detail.url !== undefined ? { url: params.detail.url } : {}),
        isPaidOnly: params.detail.isPaidOnly,
        fetchedAt: params.fetchedAt,
      },
      constraints: [...params.detail.constraints],
      ...(params.detail.signature !== undefined ? { signature: params.detail.signature } : {}),
      starterSnippets: { ...params.detail.starterSnippets },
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

    const normalizedExamples = params.detail.examples.map((ex) => TestCaseSchema.parse({ ...ex }));
    const examplesSuite: TestSuiteFile = TestSuiteFileSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      lastCaseNumber: Math.max(normalizedExamples.length, getMaxExampleSequence(normalizedExamples)),
      cases: normalizedExamples,
    });
    const examplesBaseline: RemoteExamplesBaselineFile = RemoteExamplesBaselineSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      entries: normalizedExamples.map((tc) => ({ remoteId: tc.id, localId: tc.id, testCase: tc })),
    });

    const readmeContent = renderProblemReadme(metadata, params.detail.descriptionMarkdown);
    const remoteDescriptionContent = renderRemoteDescription(
      metadata,
      params.detail.descriptionMarkdown,
    );
    const notesContent = renderProblemNotes(metadata);

    await verifyContainedDirectory(params.problemsRoot, this.workspaceRoot, {
      allowMissing: true,
      allowBaseSymlink: true,
    });
    await ensureDir(params.problemsRoot);
    await verifyContainedDirectory(params.problemsRoot, this.workspaceRoot, {
      allowMissing: false,
      allowBaseSymlink: true,
    });
    const stagingDir = path.join(
      params.problemsRoot,
      `.staging-hydrate-${workspaceId}-${this.generateStagingToken()}`,
    );
    const createdStaging = await createDirExclusive(stagingDir);
    if (!createdStaging) {
      throw new ConflictError(
        `Staging directory "${stagingDir}" already exists. Refusing to overwrite it.`,
      );
    }

    let promoted = false;
    try {
      const stagedSubdirs = this.resolveSubdirs(stagingDir, params.config.directories);
      await ensureDir(stagedSubdirs.approachesDir);
      await ensureDir(stagedSubdirs.submissionsDir);
      await ensureDir(stagedSubdirs.testsDir);

      await this.storage.writeProblem(stagingDir, metadata);
      await createFileExclusive(path.join(stagingDir, README_FILE_NAME), readmeContent);
      await atomicWriteText(
        path.join(stagingDir, REMOTE_DESCRIPTION_FILE_NAME),
        remoteDescriptionContent,
      );
      await createFileExclusive(path.join(stagingDir, NOTES_FILE_NAME), notesContent);
      await this.storage.writeTestCases(stagedSubdirs.testsDir, 'examples', examplesSuite);
      await atomicWriteJson(
        path.join(stagedSubdirs.testsDir, REMOTE_EXAMPLES_BASELINE_FILE_NAME),
        examplesBaseline,
      );

      await verifyContainedDirectory(targetDir, this.workspaceRoot, {
        allowMissing: true,
        allowBaseSymlink: true,
      });
      await verifyContainedDirectory(stagingDir, this.workspaceRoot, {
        allowMissing: false,
        allowBaseSymlink: true,
      });
      if (await pathExistsStrict(targetDir)) {
        throw new ConflictError(
          `Problem directory "${targetDir}" already exists. Refusing to overwrite it.`,
        );
      }

      await this.renamePath(stagingDir, targetDir);
      promoted = true;

      if (params.activate) {
        await this.storage.writeState({
          ...params.state,
          activeProblemId: metadata.id,
          activeApproach: null,
          updatedAt: now,
        });
      }
    } catch (error) {
      const cleanupTarget = promoted ? targetDir : stagingDir;
      await runRollback('Remote problem hydration', error, [
        {
          step: promoted ? 'remove promoted problem directory' : 'remove staging directory',
          resource: cleanupTarget,
          run: async () => {
            await verifyContainedDirectory(cleanupTarget, this.workspaceRoot, {
              allowMissing: true,
              allowBaseSymlink: true,
            });
            await this.removeDir(cleanupTarget);
          },
        },
      ]);
    }

    return {
      created: true,
      workspaceId: metadata.id,
      problemDir: targetDir,
      metadata,
      updatedFields: ['metadata', 'readme', 'description', 'notes', 'examples'],
    };
  }

  private async updateExistingRemoteProblem(params: {
    readonly existing: StoredProblemRecord;
    readonly providerId: string;
    readonly externalId: string;
    readonly detail: z.infer<typeof HydratableProblemDetailSchema>;
    readonly fetchedAt: string;
    readonly activate: boolean;
    readonly config: WorkspaceConfig;
    readonly state: WorkspaceState;
    readonly problemsRoot: string;
  }): Promise<HydrateRemoteProblemResult> {
    const existingDir = params.existing.problemDir;
    await verifyContainedDirectory(params.problemsRoot, this.workspaceRoot, {
      allowMissing: false,
      allowBaseSymlink: true,
    });
    await verifyContainedDirectory(existingDir, params.problemsRoot, {
      allowMissing: false,
      allowBaseSymlink: false,
    });

    const prevMetadata = params.existing.metadata;
    assertProblemDirectoryIdConsistent(existingDir, prevMetadata);

    const subdirs = this.resolveSubdirs(existingDir, params.config.directories);
    await verifyContainedDirectory(subdirs.testsDir, existingDir, {
      allowMissing: true,
      allowBaseSymlink: false,
    });

    const liveProblemPath = path.join(existingDir, PROBLEM_FILE_NAME);
    const liveDescriptionPath = path.join(existingDir, REMOTE_DESCRIPTION_FILE_NAME);
    const liveExamplesPath = path.join(subdirs.testsDir, EXAMPLES_TEST_FILE_NAME);
    const liveBaselinePath = path.join(subdirs.testsDir, REMOTE_EXAMPLES_BASELINE_FILE_NAME);

    await verifyRegularFileTarget(liveProblemPath, existingDir);
    const prevDescriptionRaw = await readOptionalRegularFileSafely(liveDescriptionPath, existingDir);
    const prevExamplesRaw = await readOptionalRegularFileSafely(liveExamplesPath, subdirs.testsDir);
    const prevBaselineRaw = await readOptionalRegularFileSafely(liveBaselinePath, subdirs.testsDir);
    const prevExamplesSuite = parseOptionalExamplesSuite(prevExamplesRaw, liveExamplesPath);
    const prevBaseline = parseOptionalRemoteExamplesBaseline(prevBaselineRaw, liveBaselinePath);
    const prevState = params.state;

    const now = new Date().toISOString();
    const updatedMetadata: ProblemMetadata = ProblemMetadataSchema.parse({
      schemaVersion: prevMetadata.schemaVersion,
      id: prevMetadata.id,
      frontendId: params.detail.frontendId,
      slug: params.detail.slug,
      title: params.detail.title,
      difficulty: params.detail.difficulty,
      tags: [...params.detail.tags],
      source: {
        provider: params.providerId,
        externalId: params.externalId,
        ...(params.detail.url !== undefined ? { url: params.detail.url } : {}),
        isPaidOnly: params.detail.isPaidOnly,
        fetchedAt: params.fetchedAt,
      },
      constraints: [...params.detail.constraints],
      ...(params.detail.signature !== undefined
        ? { signature: params.detail.signature }
        : prevMetadata.signature !== undefined
          ? { signature: prevMetadata.signature }
          : {}),
      starterSnippets: { ...params.detail.starterSnippets },
      status: prevMetadata.status,
      activeApproach: prevMetadata.activeApproach,
      revision: prevMetadata.revision,
      createdAt: prevMetadata.createdAt,
      updatedAt: now,
    });
    assertProblemDirectoryIdConsistent(existingDir, updatedMetadata);

    const examplesMerge = mergeRemoteExamplesSuite(
      prevExamplesSuite,
      prevBaseline,
      params.detail.examples,
    );
    const updatedRemoteDescription = renderRemoteDescription(
      updatedMetadata,
      params.detail.descriptionMarkdown,
    );

    const stagingDir = path.join(
      params.problemsRoot,
      `.staging-hydrate-update-${prevMetadata.id}-${this.generateStagingToken()}`,
    );
    const createdStaging = await createDirExclusive(stagingDir);
    if (!createdStaging) {
      throw new ConflictError(
        `Staging directory "${stagingDir}" already exists. Refusing to overwrite it.`,
      );
    }

    const stagedProblemPath = path.join(stagingDir, PROBLEM_FILE_NAME);
    const stagedDescriptionPath = path.join(stagingDir, REMOTE_DESCRIPTION_FILE_NAME);
    const stagedExamplesPath = path.join(stagingDir, EXAMPLES_TEST_FILE_NAME);
    const stagedBaselinePath = path.join(stagingDir, REMOTE_EXAMPLES_BASELINE_FILE_NAME);

    let promotedProblem = false;
    let promotedDescription = false;
    let promotedExamples = false;
    let promotedBaseline = false;
    let promotedState = false;

    try {
      await this.storage.writeProblem(stagingDir, updatedMetadata);
      await atomicWriteText(stagedDescriptionPath, updatedRemoteDescription);
      if (examplesMerge.changed) {
        await atomicWriteJson(stagedExamplesPath, examplesMerge.nextSuite);
      }
      await atomicWriteJson(stagedBaselinePath, examplesMerge.nextBaseline);

      await verifyContainedDirectory(existingDir, this.workspaceRoot, {
        allowMissing: false,
        allowBaseSymlink: true,
      });
      await verifyContainedDirectory(stagingDir, this.workspaceRoot, {
        allowMissing: false,
        allowBaseSymlink: true,
      });
      await verifyRegularFileTarget(liveProblemPath, existingDir);
      await this.renamePath(stagedProblemPath, liveProblemPath);
      promotedProblem = true;

      await verifyContainedDirectory(existingDir, this.workspaceRoot, {
        allowMissing: false,
        allowBaseSymlink: true,
      });
      await verifyRegularFileTarget(liveDescriptionPath, existingDir);
      await this.renamePath(stagedDescriptionPath, liveDescriptionPath);
      promotedDescription = true;

      await verifyContainedDirectory(subdirs.testsDir, this.workspaceRoot, {
        allowMissing: true,
        allowBaseSymlink: true,
      });
      await ensureDir(subdirs.testsDir);
      await verifyContainedDirectory(subdirs.testsDir, this.workspaceRoot, {
        allowMissing: false,
        allowBaseSymlink: true,
      });
      if (examplesMerge.changed) {
        await verifyRegularFileTarget(liveExamplesPath, subdirs.testsDir);
        await this.renamePath(stagedExamplesPath, liveExamplesPath);
        promotedExamples = true;
      }

      await verifyRegularFileTarget(liveBaselinePath, subdirs.testsDir);
      await this.renamePath(stagedBaselinePath, liveBaselinePath);
      promotedBaseline = true;

      if (params.activate) {
        await this.storage.writeState({
          ...prevState,
          activeProblemId: updatedMetadata.id,
          activeApproach: updatedMetadata.activeApproach,
          updatedAt: now,
        });
        promotedState = true;
      }
    } catch (error) {
      const rollbackSteps: RollbackStep[] = [];

      if (promotedState) {
        rollbackSteps.push({
          step: 'restore workspace state',
          resource: 'state.json',
          run: () => this.storage.writeState(prevState),
        });
      }
      if (promotedBaseline) {
        rollbackSteps.push({
          step: 'restore remote examples baseline',
          resource: liveBaselinePath,
          run: () =>
            restoreTextFileOrRemove(
              liveBaselinePath,
              subdirs.testsDir,
              this.workspaceRoot,
              prevBaselineRaw,
              this.unlinkFile,
              { allowBaseSymlink: true },
            ),
        });
      }
      if (promotedExamples) {
        rollbackSteps.push({
          step: 'restore example test cases',
          resource: liveExamplesPath,
          run: () =>
            restoreTextFileOrRemove(
              liveExamplesPath,
              subdirs.testsDir,
              this.workspaceRoot,
              prevExamplesRaw,
              this.unlinkFile,
              { allowBaseSymlink: true },
            ),
        });
      }
      if (promotedDescription) {
        rollbackSteps.push({
          step: 'restore remote problem description',
          resource: liveDescriptionPath,
          run: () =>
            restoreTextFileOrRemove(
              liveDescriptionPath,
              existingDir,
              this.workspaceRoot,
              prevDescriptionRaw,
              this.unlinkFile,
              { allowBaseSymlink: true },
            ),
        });
      }
      if (promotedProblem) {
        rollbackSteps.push({
          step: 'restore problem metadata',
          resource: liveProblemPath,
          run: async () => {
            await verifyContainedDirectory(existingDir, this.workspaceRoot, {
              allowMissing: false,
              allowBaseSymlink: true,
            });
            await verifyRegularFileTarget(liveProblemPath, existingDir);
            await this.storage.writeProblem(existingDir, prevMetadata);
          },
        });
      }
      rollbackSteps.push({
        step: 'remove hydration staging directory',
        resource: stagingDir,
        run: async () => {
          await verifyContainedDirectory(stagingDir, this.workspaceRoot, {
            allowMissing: true,
            allowBaseSymlink: true,
          });
          await this.removeDir(stagingDir);
        },
      });

      await runRollback('Remote problem hydration update', error, rollbackSteps);
    }

    const warnings: string[] = [];
    try {
      await verifyContainedDirectory(stagingDir, this.workspaceRoot, {
        allowMissing: true,
        allowBaseSymlink: true,
      });
      await this.removeDir(stagingDir);
    } catch (cleanupError) {
      const stagingName = path.basename(stagingDir);
      const tag = formatSafeCleanupTag(cleanupError);
      warnings.push(
        `Committed remote problem update, but failed to clean up temporary staging directory "${stagingName}" (${tag}). You may remove "${stagingName}" manually.`,
      );
    }

    return {
      created: false,
      workspaceId: updatedMetadata.id,
      problemDir: existingDir,
      metadata: updatedMetadata,
      updatedFields: examplesMerge.changed
        ? ['metadata', 'description', 'examples']
        : ['metadata', 'description'],
      ...(warnings.length > 0 ? { warnings } : {}),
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
    await verifyContainedDirectory(problemDir, this.workspaceRoot, {
      allowMissing: false,
      allowBaseSymlink: true,
    });
    const notesPath = path.join(problemDir, NOTES_FILE_NAME);
    const targetCheck = await verifyRegularFileTarget(notesPath, problemDir);
    if (!targetCheck.exists) {
      await safeWriteText(notesPath, renderProblemNotes(metadata));
    }
    return { problem: metadata, notesPath };
  }

  async readNotes(
    identifier?: number | string,
  ): Promise<{ problem: ProblemMetadata; notesPath: string; content: string }> {
    const { problem, notesPath } = await this.getNotesPath(identifier);
    const content = await readRegularFileSafely(notesPath, {
      expectedDir: path.dirname(notesPath),
    });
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
    const problemDir = path.dirname(notesPath);
    await verifyContainedDirectory(problemDir, this.workspaceRoot, {
      allowMissing: false,
      allowBaseSymlink: true,
    });
    await verifyRegularFileTarget(notesPath, problemDir);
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
