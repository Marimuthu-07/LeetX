import { z } from 'zod';
import {
  DifficultySchema,
  ProblemMetadataSchema,
  ProblemSignatureSchema,
  TestCaseSchema,
  type ComparisonMode,
  type TestCaseInput,
} from '../../config/schema.js';
import { RemoteConversionError } from '../../core/errors.js';
import { validateJavaSignature } from '../../languages/adapters/java-harness.js';
import { validateSignatureLongPrecision } from '../../languages/adapters/shared.js';
import type { ProblemDetail } from '../provider.interface.js';
import {
  isArrayOrListSignatureType,
  parseInputArguments,
  parseLiteralForType,
  splitTopLevelCommas,
} from '../paste-parser.js';
import { extractConstraintsFromHtmlAst } from './leetcode-constraints-extractor.js';
import {
  extractExamplesFromHtmlAst,
  type ExtractedLeetCodeExample,
} from './leetcode-examples-extractor.js';
import {
  parseLeetCodeHtml,
  renderHtmlAstToMarkdown,
  renderHtmlNodesAsInlineText,
  type HtmlNode,
} from './leetcode-html-converter.js';
import type { NormalizedLeetCodeQuestion } from './leetcode-normalizers.js';

const DESCRIPTION_STOP_LINE_REGEX = /^(?:Example(?:\s+\d+)?|Input|Constraints?)\s*(?::|$)/i;
const ANY_ORDER_PHRASE_REGEX = /\b(?:in\s+any\s+order|any\s+order)\b/i;
const NEGATED_ANY_ORDER_REGEX =
  /\b(?:not|never|cannot|can't|do\s+not|don't|must\s+not|should\s+not|need\s+not)\b[^.!?\n]*\b(?:in\s+)?any\s+order\b/i;

function extractDescriptionIntroProse(ast: readonly HtmlNode[]): string {
  const proseChunks: string[] = [];
  let stopped = false;

  const visit = (nodes: readonly HtmlNode[]): void => {
    for (const node of nodes) {
      if (stopped || node.kind !== 'element') {
        continue;
      }
      if (node.tag === 'div' && (node.attrs['class'] ?? '').toLowerCase().includes('example-block')) {
        stopped = true;
        return;
      }
      if (node.tag === 'div' || node.tag === 'section' || node.tag === 'article' || node.tag === 'center') {
        visit(node.children);
        continue;
      }

      const text = renderHtmlNodesAsInlineText(node.children, { stripCodeMarkers: true })
        .replace(/\s+/g, ' ')
        .trim();
      if (text.length === 0) {
        continue;
      }

      if (DESCRIPTION_STOP_LINE_REGEX.test(text) || (node.tag === 'pre' && /\bInput\s*:/i.test(text))) {
        stopped = true;
        return;
      }

      proseChunks.push(text);
    }
  };

  visit(ast);
  return proseChunks.join('\n');
}

function detectsPositiveUnorderedArrayHint(introProse: string): boolean {
  const clauses = introProse.split(/[.!?\n;]+/);
  for (const clause of clauses) {
    if (!ANY_ORDER_PHRASE_REGEX.test(clause)) {
      continue;
    }
    if (!NEGATED_ANY_ORDER_REGEX.test(clause)) {
      return true;
    }
  }
  return false;
}
const VerifiedExampleCaseSchema = TestCaseSchema.refine(
  (item) => item.expected !== undefined,
  'Example expected output must not be undefined.',
);

export const ProblemDetailSchema = z
  .object({
    id: ProblemMetadataSchema.shape.id,
    frontendId: ProblemMetadataSchema.shape.frontendId,
    slug: ProblemMetadataSchema.shape.slug,
    title: ProblemMetadataSchema.shape.title,
    difficulty: DifficultySchema,
    tags: z.array(z.string().min(1)),
    isPaidOnly: z.boolean(),
    descriptionMarkdown: z.string().trim().min(1),
    constraints: z.array(z.string().min(1)).min(1),
    examples: z.array(VerifiedExampleCaseSchema).min(1),
    signature: ProblemSignatureSchema.optional(),
    starterSnippets: ProblemMetadataSchema.shape.starterSnippets,
    url: z.string().url().optional(),
  })
  .strict();

function formatSafeZodIssuePath(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) {
    return 'root';
  }
  const pathText = first.path.length > 0 ? first.path.map(String).join('.') : 'root';
  return `${pathText} (${first.code})`;
}

function parseStrictJsonValue(rawText: string, exampleIndex: number): unknown {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    throw new RemoteConversionError(
      'leetcode',
      'examples',
      `Example ${exampleIndex} contains an empty literal value.`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new RemoteConversionError(
      'leetcode',
      'examples',
      `Example ${exampleIndex} contains non-JSON input or output without a typed signature.`,
    );
  }

  if (parsed === undefined) {
    throw new RemoteConversionError(
      'leetcode',
      'examples',
      `Example ${exampleIndex} produced an undefined value.`,
    );
  }

  return parsed;
}

function parseUntypedJsonArgs(inputText: string, exampleIndex: number): unknown[] {
  const trimmed = inputText.trim();
  if (trimmed.length === 0) {
    return [];
  }

  let segments: string[];
  try {
    segments = splitTopLevelCommas(trimmed, `Example ${exampleIndex} Input`);
  } catch {
    throw new RemoteConversionError(
      'leetcode',
      'examples',
      `Example ${exampleIndex} Input has unbalanced brackets or quotes.`,
    );
  }

  const assignmentRegex = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*([\s\S]+)$/;
  const parsedAssignments = segments.map((seg) => assignmentRegex.exec(seg.trim()));
  const namedCount = parsedAssignments.filter(Boolean).length;

  if (namedCount > 0 && namedCount < segments.length) {
    throw new RemoteConversionError(
      'leetcode',
      'examples',
      `Example ${exampleIndex} mixes named and positional input arguments.`,
    );
  }

  if (namedCount === segments.length) {
    const seenNames = new Set<string>();
    const args: unknown[] = [];
    for (const match of parsedAssignments) {
      const name = match![1]!;
      if (seenNames.has(name)) {
        throw new RemoteConversionError(
          'leetcode',
          'examples',
          `Example ${exampleIndex} specifies duplicate input parameter "${name}".`,
        );
      }
      seenNames.add(name);
      args.push(parseStrictJsonValue(match![2]!, exampleIndex));
    }
    return args;
  }

  return segments.map((segment) => parseStrictJsonValue(segment, exampleIndex));
}

function buildTypedTestCase(
  example: ExtractedLeetCodeExample,
  signature: NonNullable<NormalizedLeetCodeQuestion['signature']>,
  comparisonMode: ComparisonMode,
): TestCaseInput {
  let args: unknown[];
  let expected: unknown;

  try {
    const validatedSig = validateJavaSignature(signature);
    args = parseInputArguments(example.inputText, validatedSig.params, example.index);
    expected = parseLiteralForType(
      example.outputText,
      validatedSig.effectiveReturnType,
      `Example ${example.index} Output`,
    );
    validateSignatureLongPrecision(validatedSig, `ex-${example.index}`, args, expected);
  } catch {
    throw new RemoteConversionError(
      'leetcode',
      'examples',
      `Example ${example.index} could not be parsed safely against the problem signature.`,
    );
  }

  if (expected === undefined) {
    throw new RemoteConversionError(
      'leetcode',
      'examples',
      `Example ${example.index} produced an undefined expected output.`,
    );
  }

  return {
    id: `ex-${example.index}`,
    name: example.name,
    args,
    expected,
    comparisonMode,
  };
}

function buildUntypedTestCase(example: ExtractedLeetCodeExample): TestCaseInput {
  const args = parseUntypedJsonArgs(example.inputText, example.index);
  const expected = parseStrictJsonValue(example.outputText, example.index);

  return {
    id: `ex-${example.index}`,
    name: example.name,
    args,
    expected,
    comparisonMode: 'exact',
  };
}

/**
 * Adapts a validated `NormalizedLeetCodeQuestion` with `contentStatus === 'accessible'`
 * into LeetX's strict `ProblemDetail` contract. Rejects restricted, missing, ambiguous,
 * or incomplete questions rather than fabricating description Markdown, constraints, or examples.
 */
export function adaptNormalizedQuestionToProblemDetail(
  question: NormalizedLeetCodeQuestion,
): ProblemDetail {
  if (question.contentStatus !== 'accessible') {
    throw new RemoteConversionError(
      'leetcode',
      'content_access',
      `Cannot convert LeetCode question #${question.summary.id}: content status is "${question.contentStatus}".`,
    );
  }

  if (question.contentHtml === null || question.contentHtml.trim().length === 0) {
    throw new RemoteConversionError(
      'leetcode',
      'description',
      `Cannot convert LeetCode question #${question.summary.id}: HTML description is empty.`,
    );
  }

  const ast = parseLeetCodeHtml(question.contentHtml);
  const descriptionMarkdown = renderHtmlAstToMarkdown(ast);
  if (descriptionMarkdown.trim().length === 0) {
    throw new RemoteConversionError(
      'leetcode',
      'description',
      `Cannot convert LeetCode question #${question.summary.id}: converted Markdown description is empty.`,
    );
  }

  const constraints = extractConstraintsFromHtmlAst(ast);
  const rawExamples = extractExamplesFromHtmlAst(ast);

  let comparisonMode: ComparisonMode = 'exact';
  if (question.signature !== undefined) {
    try {
      const validatedSig = validateJavaSignature(question.signature);
      const introProse = extractDescriptionIntroProse(ast);
      if (
        isArrayOrListSignatureType(validatedSig.effectiveReturnType) &&
        detectsPositiveUnorderedArrayHint(introProse)
      ) {
        comparisonMode = 'unordered_array';
      }
    } catch {
      throw new RemoteConversionError(
        'leetcode',
        'schema',
        `Cannot convert LeetCode question #${question.summary.id}: problem signature failed validation.`,
      );
    }
  }

  const examples: TestCaseInput[] = rawExamples.map((rawExample) =>
    question.signature !== undefined
      ? buildTypedTestCase(rawExample, question.signature, comparisonMode)
      : buildUntypedTestCase(rawExample),
  );

  const candidate: ProblemDetail = {
    id: question.summary.id,
    frontendId: question.summary.frontendId,
    slug: question.summary.slug,
    title: question.summary.title,
    difficulty: question.summary.difficulty,
    tags: [...question.summary.tags],
    isPaidOnly: question.summary.isPaidOnly,
    descriptionMarkdown,
    constraints: [...constraints],
    examples,
    ...(question.signature !== undefined ? { signature: question.signature } : {}),
    starterSnippets: { ...question.starterSnippets },
    url: question.url,
  };

  const validated = ProblemDetailSchema.safeParse(candidate);
  if (!validated.success) {
    const location = formatSafeZodIssuePath(validated.error);
    throw new RemoteConversionError(
      'leetcode',
      'schema',
      `Converted ProblemDetail failed schema validation at "${location}".`,
    );
  }

  return candidate;
}
