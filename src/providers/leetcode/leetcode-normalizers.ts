import { ProblemSignatureSchema, type ProblemSignature } from '../../config/schema.js';
import { RemoteSchemaError } from '../../core/errors.js';
import { validateSignatureMutates } from '../../core/signature-parser.js';
import { SUPPORTED_SIGNATURE_TYPE_SET } from '../../languages/adapters/shared.js';
import { SUPPORTED_LANGUAGES, type LanguageDescriptor } from '../../languages/catalog.js';
import { inspectJavaStarterStub } from '../paste-parser.js';
import type { ProblemSummary } from '../provider.interface.js';
import {
  isPlainRecord,
} from './leetcode-graphql-client.js';
import {
  parseDailyChallengeResponse,
  parseProblemListResponse,
  parseQuestionDataResponse,
  type LeetCodeCodeSnippet,
  type LeetCodeDailyChallengeData,
  type LeetCodeProblemListData,
  type LeetCodeQuestionData,
  type LeetCodeQuestionDetailNode,
  type LeetCodeQuestionSummaryItem,
  type LeetCodeTopicTag,
} from './leetcode-response-schemas.js';

export const LEETCODE_PROBLEM_BASE_URL = 'https://leetcode.com/problems/';

const BY_LEETCODE_SLUG = new Map<string, LanguageDescriptor>();
for (const descriptor of SUPPORTED_LANGUAGES) {
  BY_LEETCODE_SLUG.set(descriptor.leetcodeSlug.toLowerCase(), descriptor);
}

/**
 * Explicit content availability classification for normalized LeetCode questions.
 * - `accessible`: non-empty HTML content was returned.
 * - `restricted_inferred`: `isPaidOnly` is true and upstream returned explicit `content: null`
 *   (inferred signal, not a confirmed entitlement error).
 * - `missing`: content was omitted (`undefined`), empty/whitespace-only, or `null` on a non-paid problem.
 */
export type LeetCodeContentStatus = 'accessible' | 'restricted_inferred' | 'missing';

/**
 * Validated intermediate representation of a LeetCode `questionData` response.
 * Keeps `contentHtml` and `rawExampleTestcases` explicitly separated from `ProblemDetail`'s
 * `descriptionMarkdown` and `examples` until HTML-to-Markdown and example extraction are
 * implemented.
 */
export interface NormalizedLeetCodeQuestion {
  readonly summary: ProblemSummary;
  readonly url: string;
  readonly contentHtml: string | null;
  readonly contentAvailable: boolean;
  readonly contentStatus: LeetCodeContentStatus;
  readonly starterSnippets: Readonly<Record<string, string>>;
  readonly signature?: ProblemSignature | undefined;
  readonly rawExampleTestcases: string | null;
  readonly hints: readonly string[];
}

export interface NormalizedLeetCodeDailyChallenge {
  readonly date: string;
  readonly link?: string | undefined;
  readonly question: NormalizedLeetCodeQuestion;
}

function parsePositiveQuestionId(rawQuestionId: string): number {
  const parsed = Number.parseInt(rawQuestionId, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new RemoteSchemaError('leetcode', 'LeetCode questionId must be a positive safe integer.');
  }
  return parsed;
}

function isValidCalendarDate(dateStr: string): boolean {
  const parts = dateStr.split('-');
  if (parts.length !== 3) {
    return false;
  }
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

function normalizeTopicTags(tags: readonly LeetCodeTopicTag[] | null | undefined): readonly string[] {
  if (!tags || tags.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    const clean = tag.name.trim();
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Maps LeetCode `codeSnippets` (`langSlug`) onto supported LeetX catalog language IDs.
 * Unknown or unsupported upstream languages are ignored, and duplicates keep the first
 * non-empty snippet deterministically.
 */
export function mapLeetCodeStarterSnippets(
  snippets: readonly LeetCodeCodeSnippet[] | null | undefined,
): Readonly<Record<string, string>> {
  if (!snippets || snippets.length === 0) {
    return {};
  }

  const mapped: Record<string, string> = {};
  for (const snippet of snippets) {
    const descriptor = BY_LEETCODE_SLUG.get(snippet.langSlug.trim().toLowerCase());
    if (!descriptor) {
      continue;
    }
    if (snippet.code.trim().length === 0) {
      continue;
    }
    if (!(descriptor.id in mapped)) {
      mapped[descriptor.id] = snippet.code;
    }
  }
  return mapped;
}

function isSystemDesignMetaData(rawMetaData: string | null | undefined): boolean {
  if (!rawMetaData || rawMetaData.trim().length === 0) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMetaData);
  } catch {
    return false;
  }
  if (!isPlainRecord(parsed)) {
    return false;
  }
  if (parsed['systemdesign'] === true) {
    return true;
  }
  const className = parsed['classname'];
  return typeof className === 'string' && className.trim().length > 0 && className.trim() !== 'Solution';
}

/**
 * Best-effort conservative signature extraction from a mapped Java starter snippet.
 * Returns `undefined` when extraction is ambiguous, design-based, or uses unsupported types.
 */
export function tryExtractLeetCodeSignature(
  starterSnippets: Readonly<Record<string, string>>,
  rawMetaData?: string | null,
): ProblemSignature | undefined {
  if (isSystemDesignMetaData(rawMetaData)) {
    return undefined;
  }

  const javaSnippet = starterSnippets['java'];
  if (!javaSnippet) {
    return undefined;
  }

  try {
    const stub = inspectJavaStarterStub(javaSnippet);
    if (!SUPPORTED_SIGNATURE_TYPE_SET.has(stub.returnType)) {
      return undefined;
    }
    for (const param of stub.params) {
      if (param.type === 'void' || !SUPPORTED_SIGNATURE_TYPE_SET.has(param.type)) {
        return undefined;
      }
    }

    let mutates: string | undefined;
    if (stub.returnType === 'void') {
      if (stub.mutableParamCandidates.length !== 1) {
        return undefined;
      }
      mutates = validateSignatureMutates(
        stub.returnType,
        stub.params,
        stub.mutableParamCandidates[0],
      );
    }

    const candidate: ProblemSignature = {
      kind: 'function',
      className: 'Solution',
      methodName: stub.methodName,
      params: [...stub.params],
      returnType: stub.returnType,
      ...(mutates !== undefined ? { mutates } : {}),
    };

    return ProblemSignatureSchema.parse(candidate);
  } catch {
    return undefined;
  }
}

export function normalizeQuestionSummary(item: LeetCodeQuestionSummaryItem): ProblemSummary {
  const id = parsePositiveQuestionId(item.questionId);
  return {
    id,
    frontendId: item.questionFrontendId,
    slug: item.titleSlug,
    title: item.title,
    difficulty: item.difficulty,
    tags: normalizeTopicTags(item.topicTags),
    isPaidOnly: item.isPaidOnly,
  };
}

export function normalizeProblemList(data: LeetCodeProblemListData | unknown): readonly ProblemSummary[] {
  const validated = parseProblemListResponse(data);
  return validated.problemsetQuestionList.questions.map((item) => normalizeQuestionSummary(item));
}

function classifyContentStatus(
  rawContent: string | null | undefined,
  isPaidOnly: boolean,
): { readonly contentHtml: string | null; readonly contentStatus: LeetCodeContentStatus } {
  if (typeof rawContent === 'string' && rawContent.trim().length > 0) {
    return {
      contentHtml: rawContent,
      contentStatus: 'accessible',
    };
  }
  if (rawContent === null && isPaidOnly) {
    return {
      contentHtml: null,
      contentStatus: 'restricted_inferred',
    };
  }
  return {
    contentHtml: null,
    contentStatus: 'missing',
  };
}

export function normalizeQuestionNode(node: LeetCodeQuestionDetailNode): NormalizedLeetCodeQuestion {
  const summary = normalizeQuestionSummary(node);
  const { contentHtml, contentStatus } = classifyContentStatus(node.content, summary.isPaidOnly);
  const contentAvailable = contentStatus === 'accessible';
  const starterSnippets = mapLeetCodeStarterSnippets(node.codeSnippets);
  const signature = tryExtractLeetCodeSignature(starterSnippets, node.metaData);

  const rawExampleTestcases =
    typeof node.exampleTestcases === 'string' && node.exampleTestcases.trim().length > 0
      ? node.exampleTestcases
      : typeof node.sampleTestCase === 'string' && node.sampleTestCase.trim().length > 0
        ? node.sampleTestCase
        : null;

  const hints = (node.hints ?? [])
    .map((hint) => hint.trim())
    .filter((hint) => hint.length > 0);

  return {
    summary,
    url: `${LEETCODE_PROBLEM_BASE_URL}${summary.slug}/`,
    contentHtml,
    contentAvailable,
    contentStatus,
    starterSnippets,
    ...(signature !== undefined ? { signature } : {}),
    rawExampleTestcases,
    hints,
  };
}

export function normalizeQuestionData(
  data: LeetCodeQuestionData | unknown,
): NormalizedLeetCodeQuestion | null {
  const validated = parseQuestionDataResponse(data);
  if (validated.question === null) {
    return null;
  }
  return normalizeQuestionNode(validated.question);
}

export function normalizeDailyChallenge(
  data: LeetCodeDailyChallengeData | unknown,
): NormalizedLeetCodeDailyChallenge | null {
  const validated = parseDailyChallengeResponse(data);
  const challenge = validated.activeDailyCodingChallengeQuestion;
  if (challenge === null) {
    return null;
  }

  if (!isValidCalendarDate(challenge.date)) {
    throw new RemoteSchemaError(
      'leetcode',
      'LeetCode activeDailyCodingChallengeQuestion returned an invalid calendar date.',
    );
  }

  if (challenge.question === null) {
    return null;
  }

  return {
    date: challenge.date,
    ...(typeof challenge.link === 'string' ? { link: challenge.link } : {}),
    question: normalizeQuestionNode(challenge.question),
  };
}
