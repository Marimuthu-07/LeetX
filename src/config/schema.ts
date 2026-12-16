import path from 'node:path';
import { z } from 'zod';
import { isValidEntryFileName } from '../utils/paths.js';
import {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_DIRECTORY_CONFIG,
  DEFAULT_ENABLED_LANGUAGES,
  DEFAULT_PROBLEM_ID_PAD_WIDTH,
  DEFAULT_TEST_TIMEOUT_MS,
} from './defaults.js';

export const IsoTimestampSchema = z.string().datetime({ offset: true });

export const DifficultySchema = z.enum(['easy', 'medium', 'hard']);

export const SAFE_DIRECTORY_SEGMENT_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

export const SafeDirectorySegmentSchema = z
  .string()
  .trim()
  .min(1, 'Directory name cannot be empty.')
  .refine((val) => !path.isAbsolute(val), 'Directory must be relative, not absolute.')
  .refine(
    (val) => !val.includes('/') && !val.includes('\\') && !val.includes('..') && !val.includes('\0'),
    'Directory must be a single safe segment without path separators or "..".',
  )
  .refine(
    (val) => SAFE_DIRECTORY_SEGMENT_REGEX.test(val),
    'Directory must start with an alphanumeric character and contain only letters, digits, "_" or "-".',
  );

export const DirectoryLayoutSchema = z.object({
  problemsDir: SafeDirectorySegmentSchema.default(DEFAULT_DIRECTORY_CONFIG.problemsDir),
  approachesDir: SafeDirectorySegmentSchema.default(DEFAULT_DIRECTORY_CONFIG.approachesDir),
  submissionsDir: SafeDirectorySegmentSchema.default(DEFAULT_DIRECTORY_CONFIG.submissionsDir),
  testsDir: SafeDirectorySegmentSchema.default(DEFAULT_DIRECTORY_CONFIG.testsDir),
});

export const WorkspaceConfigSchema = z.object({
  schemaVersion: z.literal(CURRENT_SCHEMA_VERSION).default(CURRENT_SCHEMA_VERSION),
  workspaceName: z.string().min(1).default('LeetX'),
  defaultLanguage: z.string().min(1).default('java'),
  defaultProvider: z.enum(['local', 'leetcode']).default('local'),
  editor: z.string().min(1).optional(),
  problemIdPadWidth: z.number().int().min(1).max(8).default(DEFAULT_PROBLEM_ID_PAD_WIDTH),
  testTimeoutMs: z.number().int().min(100).max(120_000).default(DEFAULT_TEST_TIMEOUT_MS),
  directories: DirectoryLayoutSchema.default(DEFAULT_DIRECTORY_CONFIG),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});

export const LanguageEntryConfigSchema = z.object({
  enabled: z.boolean().default(true),
  compilerPath: z.string().min(1).optional(),
  runtimePath: z.string().min(1).optional(),
  formatterPath: z.string().min(1).optional(),
  compileFlags: z.array(z.string()).default([]),
});

export const LanguagesConfigSchema = z.object({
  schemaVersion: z.literal(CURRENT_SCHEMA_VERSION).default(CURRENT_SCHEMA_VERSION),
  enabled: z.array(z.string().min(1)).default([...DEFAULT_ENABLED_LANGUAGES]),
  languages: z.record(z.string().min(1), LanguageEntryConfigSchema).default({}),
  updatedAt: IsoTimestampSchema,
});

export const WorkspaceStateSchema = z.object({
  schemaVersion: z.literal(CURRENT_SCHEMA_VERSION).default(CURRENT_SCHEMA_VERSION),
  activeProblemId: z.number().int().positive().nullable().default(null),
  activeApproach: z.string().min(1).nullable().default(null),
  activeLanguage: z.string().min(1).nullable().default(null),
  lastDoctorRunAt: IsoTimestampSchema.nullable().default(null),
  updatedAt: IsoTimestampSchema,
});

export const MethodParameterSchema = z.object({
  name: z.string().min(1),
  type: z.string().min(1),
});

export const ProblemSignatureSchema = z.object({
  kind: z.enum(['function', 'design']),
  className: z.string().min(1).optional(),
  methodName: z.string().min(1),
  params: z.array(MethodParameterSchema),
  returnType: z.string().min(1),
  mutates: z.string().min(1).optional(),
});

export const ProblemSourceSchema = z.object({
  provider: z.string().min(1),
  externalId: z.string().min(1).optional(),
  url: z.string().url().optional(),
  isPaidOnly: z.boolean().default(false),
  fetchedAt: IsoTimestampSchema.optional(),
});

export const RevisionMetadataSchema = z.object({
  count: z.number().int().nonnegative().default(0),
  confidence: z.number().int().min(1).max(5).nullable().default(null),
  lastReviewedAt: IsoTimestampSchema.nullable().default(null),
  dueAt: IsoTimestampSchema.nullable().default(null),
});

export const ProblemStatusSchema = z.enum(['unstarted', 'in_progress', 'solved', 'revisit']);

export const ProblemMetadataSchema = z.object({
  schemaVersion: z.literal(CURRENT_SCHEMA_VERSION).default(CURRENT_SCHEMA_VERSION),
  id: z.number().int().positive(),
  frontendId: z.string().min(1),
  slug: z.string().min(1).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  title: z.string().min(1),
  difficulty: DifficultySchema,
  tags: z.array(z.string().min(1)).default([]),
  source: ProblemSourceSchema,
  constraints: z.array(z.string()).default([]),
  signature: ProblemSignatureSchema.optional(),
  starterSnippets: z.record(z.string().min(1), z.string()).default({}),
  status: ProblemStatusSchema.default('unstarted'),
  activeApproach: z.string().min(1).nullable().default(null),
  revision: RevisionMetadataSchema.default({
    count: 0,
    confidence: null,
    lastReviewedAt: null,
    dueAt: null,
  }),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});

export const SafeEntryFileSchema = z
  .string()
  .min(1, 'Entry filename cannot be empty.')
  .refine(
    isValidEntryFileName,
    'Entry filename must be a single safe relative filename without path separators or traversal.',
  );

export const ApproachLanguageStateSchema = z.object({
  entryFile: SafeEntryFileSchema,
  status: z.enum(['stub', 'wip', 'passing', 'submitted']).default('stub'),
  lastTestedAt: IsoTimestampSchema.optional(),
  lastRunSummary: z
    .object({
      passed: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
      maxDurationMs: z.number().nonnegative(),
    })
    .optional(),
  leetcodeAccepted: z.boolean().default(false),
});

export const ComplexitySchema = z.object({
  time: z.string().min(1),
  space: z.string().min(1),
  notes: z.string().optional(),
});

export const ApproachMetadataSchema = z.object({
  schemaVersion: z.literal(CURRENT_SCHEMA_VERSION).default(CURRENT_SCHEMA_VERSION),
  name: z.string().min(1).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  displayName: z.string().min(1),
  summary: z.string().default(''),
  pattern: z.string().optional(),
  complexity: ComplexitySchema.optional(),
  languages: z.record(z.string().min(1), ApproachLanguageStateSchema).default({}),
  mistakes: z.array(z.string()).default([]),
  isSubmissionCandidate: z.boolean().default(false),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});

export const ComparisonModeSchema = z.enum([
  'exact',
  'unordered_array',
  'float_tolerance',
  'custom_json',
]);

export const TestCaseSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  args: z.array(z.unknown()),
  expected: z.unknown(),
  comparisonMode: ComparisonModeSchema.default('exact'),
});

export const TestSuiteFileSchema = z
  .object({
    schemaVersion: z.literal(CURRENT_SCHEMA_VERSION).default(CURRENT_SCHEMA_VERSION),
    lastCaseNumber: z.number().int().nonnegative().optional(),
    cases: z.array(TestCaseSchema).default([]),
  })
  .superRefine((suite, ctx) => {
    const seen = new Set<string>();
    suite.cases.forEach((testCase, index) => {
      if (seen.has(testCase.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['cases', index, 'id'],
          message: `Duplicate test case id "${testCase.id}".`,
        });
      }
      seen.add(testCase.id);
    });
  });

export const TestRunRecordSchema = z.object({
  schemaVersion: z.literal(CURRENT_SCHEMA_VERSION).default(CURRENT_SCHEMA_VERSION),
  approachName: z.string().min(1),
  languageId: z.string().min(1),
  suiteKind: z.enum(['examples', 'custom', 'all']),
  passedCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
  totalDurationMs: z.number().nonnegative(),
  ranAt: IsoTimestampSchema,
});

export const SubmissionManifestEntrySchema = z.object({
  languageId: z.string().min(1),
  approachName: z.string().min(1),
  sourceFile: z.string().min(1),
  entryFile: SafeEntryFileSchema,
  promotedAt: IsoTimestampSchema,
  stale: z.boolean().optional(),
  staleReason: z.string().min(1).optional(),
});

export const SubmissionManifestSchema = z.object({
  schemaVersion: z.literal(CURRENT_SCHEMA_VERSION).default(CURRENT_SCHEMA_VERSION),
  entries: z.record(z.string().min(1), SubmissionManifestEntrySchema).default({}),
  updatedAt: IsoTimestampSchema.optional(),
});

export type DirectoryLayout = z.infer<typeof DirectoryLayoutSchema>;
export type WorkspaceConfig = z.infer<typeof WorkspaceConfigSchema>;
export type LanguageEntryConfig = z.infer<typeof LanguageEntryConfigSchema>;
export type LanguagesConfig = z.infer<typeof LanguagesConfigSchema>;
export type WorkspaceState = z.infer<typeof WorkspaceStateSchema>;
export type ProblemMetadata = z.infer<typeof ProblemMetadataSchema>;
export type ApproachMetadata = z.infer<typeof ApproachMetadataSchema>;
export type TestSuiteFile = z.infer<typeof TestSuiteFileSchema>;
export type MethodParameter = z.infer<typeof MethodParameterSchema>;
export type ProblemSignature = z.infer<typeof ProblemSignatureSchema>;
export type ComparisonMode = z.infer<typeof ComparisonModeSchema>;
export type TestCaseInput = z.infer<typeof TestCaseSchema>;
export type TestRunRecord = z.infer<typeof TestRunRecordSchema>;
export type SubmissionManifestEntry = z.infer<typeof SubmissionManifestEntrySchema>;
export type SubmissionManifest = z.infer<typeof SubmissionManifestSchema>;
export type Difficulty = z.infer<typeof DifficultySchema>;
export type ProblemStatus = z.infer<typeof ProblemStatusSchema>;
