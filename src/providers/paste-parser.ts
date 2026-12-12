import {
  ComparisonModeSchema,
  DifficultySchema,
  type ComparisonMode,
  type Difficulty,
  type MethodParameter,
  type ProblemSignature,
} from '../config/schema.js';
import { ConfigValidationError, LeetxError } from '../core/errors.js';
import {
  isMutableSignatureType,
  validateMethodName,
  validateValueForSignatureType,
} from '../core/signature-parser.js';
import {
  validateJavaIdentifier,
  validateJavaSignature,
} from '../languages/adapters/java-harness.js';
import { validateSignatureLongPrecision } from '../languages/adapters/shared.js';

export interface ParsedPasteExample {
  readonly index: number;
  readonly name?: string | undefined;
  readonly args: readonly unknown[];
  readonly expected: unknown;
}

export interface ParsedSetupProblem {
  readonly problemId: number;
  readonly title: string;
  readonly difficulty: Difficulty;
  readonly tags: readonly string[];
  readonly constraints: readonly string[];
  readonly description: string;
  readonly signature: ProblemSignature;
  readonly examples: readonly ParsedPasteExample[];
  readonly suggestsUnorderedArray: boolean;
  readonly comparisonMode: ComparisonMode;
}

export interface ParseSetupPasteInput {
  readonly problemId: number;
  readonly rawText: string;
  readonly titleOverride?: string | undefined;
  readonly difficultyOverride?: string | undefined;
  readonly tagsOverride?: readonly string[] | undefined;
  readonly mutates?: string | undefined;
  readonly mode?: string | undefined;
}

export interface JavaStubInfo {
  readonly methodName: string;
  readonly params: readonly MethodParameter[];
  readonly returnType: string;
  readonly mutableParamCandidates: readonly string[];
  readonly spanStart: number;
  readonly spanEnd: number;
}

/**
 * Masks Java comments and string/char literals with spaces while preserving
 * exact character indices and newline positions.
 */
function maskJavaCommentsAndLiterals(source: string): string {
  const chars = [...source];
  let i = 0;

  while (i < chars.length) {
    const ch = chars[i];
    const next = chars[i + 1];

    if (ch === '/' && next === '/') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < chars.length && chars[i] !== '\n') {
        chars[i] = ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < chars.length && !(chars[i] === '*' && chars[i + 1] === '/')) {
        if (chars[i] !== '\n') {
          chars[i] = ' ';
        }
        i += 1;
      }
      if (i < chars.length) {
        chars[i] = ' ';
        if (i + 1 < chars.length) {
          chars[i + 1] = ' ';
        }
        i += 2;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      chars[i] = ' ';
      i += 1;
      while (i < chars.length) {
        if (chars[i] === '\\') {
          if (chars[i] !== '\n') chars[i] = ' ';
          if (i + 1 < chars.length && chars[i + 1] !== '\n') chars[i + 1] = ' ';
          i += 2;
          continue;
        }
        const cur = chars[i];
        if (cur !== '\n') {
          chars[i] = ' ';
        }
        i += 1;
        if (cur === quote) {
          break;
        }
      }
      continue;
    }

    i += 1;
  }

  return chars.join('');
}

function normalizeJavaType(rawType: string): string {
  return rawType
    .replace(/\s+/g, ' ')
    .replace(/\s*<\s*/g, '<')
    .replace(/\s*>\s*/g, '>')
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*\[\s*/g, '[')
    .replace(/\s*\]\s*/g, ']')
    .replace(/>(?=[^\s>,\[])/g, '> ')
    .trim();
}

export function splitTopLevelCommas(raw: string, contextLabel: string): string[] {
  const parts: string[] = [];
  let angle = 0;
  let square = 0;
  let brace = 0;
  let paren = 0;
  let inString: '"' | "'" | null = null;
  let start = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inString) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === '<') angle += 1;
    else if (ch === '>') angle -= 1;
    else if (ch === '[') square += 1;
    else if (ch === ']') square -= 1;
    else if (ch === '{') brace += 1;
    else if (ch === '}') brace -= 1;
    else if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === ',' && angle === 0 && square === 0 && brace === 0 && paren === 0) {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }

    if (angle < 0 || square < 0 || brace < 0 || paren < 0) {
      throw new ConfigValidationError(`Unbalanced brackets in ${contextLabel}: ${raw}`);
    }
  }

  if (inString !== null) {
    throw new ConfigValidationError(`Unterminated quote in ${contextLabel}: ${raw}`);
  }
  if (angle !== 0 || square !== 0 || brace !== 0 || paren !== 0) {
    throw new ConfigValidationError(`Unclosed brackets in ${contextLabel}: ${raw}`);
  }

  parts.push(raw.slice(start));
  return parts;
}

function parseJavaParamList(rawParams: string): MethodParameter[] {
  const trimmed = rawParams.trim();
  if (!trimmed) {
    return [];
  }

  const segments = splitTopLevelCommas(trimmed, 'Java parameter list');
  const seen = new Set<string>();
  const params: MethodParameter[] = [];

  for (const seg of segments) {
    const clean = seg.trim().replace(/^(?:final\s+)+/, '').trim();
    if (!clean) {
      throw new ConfigValidationError(`Empty parameter entry in Java signature: "${rawParams}".`);
    }
    if (clean.includes('...')) {
      throw new LeetxError(
        'UNSUPPORTED_SIGNATURE_TYPE',
        `Unsupported Java varargs parameter "${clean}".`,
      );
    }

    const match = /^(.*\S)\s+([a-zA-Z_][a-zA-Z0-9_]*)$/.exec(clean);
    if (!match?.[1] || !match[2]) {
      throw new ConfigValidationError(
        `Could not parse Java parameter "${clean}". Expected "<type> <name>".`,
      );
    }

    const type = normalizeJavaType(match[1]);
    const name = validateJavaIdentifier(match[2], 'parameter name');
    if (seen.has(name)) {
      throw new ConfigValidationError(`Duplicate parameter name "${name}" in Java signature.`);
    }
    seen.add(name);
    params.push({ name, type });
  }

  return params;
}

function findBraceMatch(masked: string, openBraceIndex: number): number {
  let depth = 0;
  for (let i = openBraceIndex; i < masked.length; i += 1) {
    if (masked[i] === '{') {
      depth += 1;
    } else if (masked[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Inspects a pasted text block for a Java `class Solution` starter stub without
 * mutating or guessing unsupported design classes.
 */
export function inspectJavaStarterStub(rawText: string): JavaStubInfo {
  const designCommentMatch =
    /\bYour\s+([A-Za-z_][A-Za-z0-9_]*)\s+object\s+will\s+be\s+instantiated\s+and\s+called\s+as\s+such\b/i.exec(
      rawText,
    );
  if (designCommentMatch?.[1] && designCommentMatch[1] !== 'Solution') {
    throw new LeetxError(
      'UNSUPPORTED_SIGNATURE_TYPE',
      `Design problems (class "${designCommentMatch[1]}") are not supported; LeetX supports only function-style "class Solution" problems.`,
    );
  }

  const masked = maskJavaCommentsAndLiterals(rawText);
  const classRegex = /\bclass\s+([A-Za-z_][A-Za-z0-9_]*)\b/g;
  const foundClasses: Array<{ name: string; index: number; openBrace: number; closeBrace: number }> =
    [];

  let classMatch: RegExpExecArray | null;
  while ((classMatch = classRegex.exec(masked)) !== null) {
    const className = classMatch[1]!;
    const openBrace = masked.indexOf('{', classMatch.index + classMatch[0].length);
    if (openBrace === -1) {
      throw new ConfigValidationError(
        `Malformed Java class "${className}" in pasted input: missing opening "{".`,
      );
    }
    const closeBrace = findBraceMatch(masked, openBrace);
    if (closeBrace === -1) {
      throw new ConfigValidationError(
        `Malformed Java class "${className}" in pasted input: missing closing "}".`,
      );
    }
    foundClasses.push({ name: className, index: classMatch.index, openBrace, closeBrace });
  }

  const nonHelperClasses = foundClasses.filter(
    (c) => c.name !== 'ListNode' && c.name !== 'TreeNode',
  );
  const nonSolutionClass = nonHelperClasses.find((c) => c.name !== 'Solution');
  if (nonSolutionClass) {
    throw new LeetxError(
      'UNSUPPORTED_SIGNATURE_TYPE',
      `Design problems (class "${nonSolutionClass.name}") are not supported; LeetX supports only function-style "class Solution" problems.`,
    );
  }

  const solutionClass = nonHelperClasses.find((c) => c.name === 'Solution');
  if (!solutionClass) {
    throw new ConfigValidationError(
      'Missing Java starter stub: expected a "class Solution { ... }" block with a method signature.',
    );
  }

  // Scan top-level members inside `class Solution { ... }` (brace depth 0 relative to body).
  const bodyRaw = rawText.slice(solutionClass.openBrace + 1, solutionClass.closeBrace);
  const bodyMasked = masked.slice(solutionClass.openBrace + 1, solutionClass.closeBrace);
  const topLevelSegments: string[] = [];
  let depth = 0;
  let segStart = 0;

  for (let i = 0; i < bodyMasked.length; i += 1) {
    const ch = bodyMasked[i];
    if (ch === '{') {
      if (depth === 0) {
        topLevelSegments.push(bodyRaw.slice(segStart, i + 1));
      }
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        segStart = i + 1;
      }
    } else if (ch === ';' && depth === 0) {
      topLevelSegments.push(bodyRaw.slice(segStart, i + 1));
      segStart = i + 1;
    }
  }

  const methods: Array<{ returnType: string; methodName: string; params: MethodParameter[] }> = [];
  const methodRegex =
    /(?:(?:public|private|protected|static|final)\s+)*([A-Za-z_][A-Za-z0-9_<>\[\],\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*(?:\{|;)\s*$/;

  for (const segment of topLevelSegments) {
    const strippedSeg = maskJavaCommentsAndLiterals(segment).trim();
    if (!strippedSeg) {
      continue;
    }
    const constructorRegex =
      /^(?:(?:public|private|protected)\s+)?Solution\s*\([^)]*\)\s*(?:\{|;)\s*$/;
    if (constructorRegex.test(strippedSeg)) {
      throw new LeetxError(
        'UNSUPPORTED_SIGNATURE_TYPE',
        'Design/constructor-based Solution classes are not supported; expected a single function-style method.',
      );
    }
    if (/\b(?:class|interface|enum|record)\s+/.test(strippedSeg)) {
      continue;
    }

    const match = methodRegex.exec(segment.trim());
    if (!match?.[1] || !match[2]) {
      continue;
    }

    const returnType = normalizeJavaType(match[1]);
    const methodName = validateMethodName(match[2]);
    const params = parseJavaParamList(match[3] ?? '');
    methods.push({ returnType, methodName, params });
  }

  if (methods.length === 0) {
    throw new ConfigValidationError(
      'Could not find a solution method signature inside "class Solution".',
    );
  }
  if (methods.length > 1) {
    throw new LeetxError(
      'UNSUPPORTED_SIGNATURE_TYPE',
      `Found multiple methods inside "class Solution" (${methods.map((m) => m.methodName).join(', ')}); expected a single function-style method.`,
    );
  }

  const target = methods[0]!;
  const mutableParamCandidates = target.params
    .filter((p) => isMutableSignatureType(p.type))
    .map((p) => p.name);

  let spanStart = solutionClass.index;
  const beforeClass = rawText.slice(0, solutionClass.index);
  const linesBefore = beforeClass.split(/\r?\n/);
  // Expand span backwards to skip preceding `public class Solution` modifiers, imports, or fenced ```java
  let walkBackChars = 0;
  for (let idx = linesBefore.length - 1; idx >= 0; idx -= 1) {
    const line = linesBefore[idx]!.trim();
    if (
      line === '' ||
      line === 'public' ||
      line.startsWith('import ') ||
      line.startsWith('```')
    ) {
      walkBackChars += linesBefore[idx]!.length + (idx < linesBefore.length - 1 ? 1 : 0);
      continue;
    }
    break;
  }
  spanStart = Math.max(0, solutionClass.index - walkBackChars);

  let spanEnd = solutionClass.closeBrace + 1;
  const afterClass = rawText.slice(spanEnd);
  const fenceClose = /^\s*```/.exec(afterClass);
  if (fenceClose) {
    spanEnd += fenceClose[0].length;
  }

  return {
    methodName: target.methodName,
    params: target.params,
    returnType: target.returnType,
    mutableParamCandidates,
    spanStart,
    spanEnd,
  };
}

function convertSingleQuotedCharLiterals(raw: string): string {
  const out: string[] = [];
  let i = 0;
  let inDoubleQuote = false;

  while (i < raw.length) {
    const ch = raw[i]!;
    if (inDoubleQuote) {
      out.push(ch);
      if (ch === '\\' && i + 1 < raw.length) {
        out.push(raw[i + 1]!);
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDoubleQuote = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inDoubleQuote = true;
      out.push(ch);
      i += 1;
      continue;
    }

    if (ch === "'") {
      // Parse single-quoted 1-char literal (e.g. 'a', '\n', '\'', '\\')
      i += 1;
      if (i >= raw.length) {
        throw new ConfigValidationError(`Unterminated char literal in ${raw}`);
      }
      let valueChar: string;
      if (raw[i] === '\\') {
        if (i + 1 >= raw.length) {
          throw new ConfigValidationError(`Incomplete escape in char literal: ${raw}`);
        }
        const esc = raw[i + 1]!;
        switch (esc) {
          case 'n':
            valueChar = '\n';
            break;
          case 'r':
            valueChar = '\r';
            break;
          case 't':
            valueChar = '\t';
            break;
          case '\\':
            valueChar = '\\';
            break;
          case "'":
            valueChar = "'";
            break;
          case '"':
            valueChar = '"';
            break;
          default:
            throw new ConfigValidationError(`Unsupported escape "\\${esc}" in char literal.`);
        }
        i += 2;
      } else {
        valueChar = raw[i]!;
        i += 1;
      }
      if (raw[i] !== "'") {
        throw new ConfigValidationError(`Expected closing single quote for char literal in ${raw}`);
      }
      i += 1;
      out.push(JSON.stringify(valueChar));
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

export function parseLiteralForType(rawValue: string, type: string, context: string): unknown {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new ConfigValidationError(`Empty value for ${context} (${type}).`);
  }

  const candidateJson =
    type === 'char' || type === 'char[]' || type === 'char[][]'
      ? convertSingleQuotedCharLiterals(trimmed)
      : trimmed;

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidateJson);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ConfigValidationError(
      `Invalid value for ${context} (${type}): ${detail}. Received: ${trimmed}`,
      error,
    );
  }

  validateValueForSignatureType(parsed, type, context);
  return parsed;
}

export function parseInputArguments(
  inputText: string,
  params: readonly MethodParameter[],
  exampleIndex: number,
): unknown[] {
  const trimmed = inputText.trim();
  if (params.length === 0) {
    if (trimmed !== '') {
      throw new ConfigValidationError(
        `Example ${exampleIndex} expected no Input arguments for 0-parameter method, got "${trimmed}".`,
      );
    }
    return [];
  }

  if (!trimmed) {
    throw new ConfigValidationError(
      `Example ${exampleIndex} has an empty Input; expected ${params.length} argument(s).`,
    );
  }

  const segments = splitTopLevelCommas(trimmed, `Example ${exampleIndex} Input`);
  const assignmentRegex = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*([\s\S]+)$/;
  const parsedAssignments = segments.map((seg) => assignmentRegex.exec(seg.trim()));
  const namedCount = parsedAssignments.filter(Boolean).length;

  if (namedCount > 0 && namedCount < segments.length) {
    throw new ConfigValidationError(
      `Example ${exampleIndex} mixes named ("name = value") and positional Input arguments.`,
    );
  }

  if (namedCount === segments.length) {
    const byName = new Map<string, string>();
    for (const match of parsedAssignments) {
      const name = match![1]!;
      const rawVal = match![2]!;
      if (byName.has(name)) {
        throw new ConfigValidationError(
          `Example ${exampleIndex} specifies duplicate Input parameter "${name}".`,
        );
      }
      byName.set(name, rawVal);
    }

    const expectedNames = new Set(params.map((p) => p.name));
    for (const name of byName.keys()) {
      if (!expectedNames.has(name)) {
        throw new ConfigValidationError(
          `Example ${exampleIndex} Input parameter "${name}" does not match signature (${params.map((p) => p.name).join(', ')}).`,
        );
      }
    }

    return params.map((param) => {
      const rawVal = byName.get(param.name);
      if (rawVal === undefined) {
        throw new ConfigValidationError(
          `Example ${exampleIndex} is missing Input argument "${param.name}".`,
        );
      }
      return parseLiteralForType(rawVal, param.type, `Example ${exampleIndex} "${param.name}"`);
    });
  }

  if (segments.length !== params.length) {
    throw new ConfigValidationError(
      `Example ${exampleIndex} expected ${params.length} Input argument(s), got ${segments.length}.`,
    );
  }

  return params.map((param, idx) =>
    parseLiteralForType(
      segments[idx]!,
      param.type,
      `Example ${exampleIndex} argument #${idx + 1} ("${param.name}")`,
    ),
  );
}

function bracketBalanceDelta(text: string): number {
  let depth = 0;
  let inString: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === '[' || ch === '{' || ch === '(') depth += 1;
    else if (ch === ']' || ch === '}' || ch === ')') depth -= 1;
  }
  return depth;
}

interface RawExampleBlock {
  readonly index: number;
  readonly name?: string | undefined;
  readonly inputText: string;
  readonly outputText: string;
}

function extractExampleBlocks(proseText: string): RawExampleBlock[] {
  const lines = proseText.split(/\r?\n/);
  const blocks: RawExampleBlock[] = [];
  let state: 'idle' | 'input' | 'output' = 'idle';
  let currentExampleName: string | undefined;
  let inputLines: string[] = [];
  let outputLines: string[] = [];
  let exampleCounter = 0;

  const flushOutput = (): void => {
    const outputText = outputLines.join('\n').trim();
    if (!outputText) {
      throw new ConfigValidationError(
        `Example ${exampleCounter} has an empty Output value; refusing to guess expected output.`,
      );
    }
    blocks.push({
      index: exampleCounter,
      name: currentExampleName,
      inputText: inputLines.join('\n').trim(),
      outputText,
    });
    state = 'idle';
    currentExampleName = undefined;
    inputLines = [];
    outputLines = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const exampleHeader = /^Example(?:\s+(\d+))?\s*:?\s*$/i.exec(trimmed);
    const inputStart = /^Input\s*:(.*)$/i.exec(trimmed);
    const outputStart = /^Output\s*:(.*)$/i.exec(trimmed);
    const sectionStop =
      /^(?:Explanation|Note|Constraints?|Follow[- ]?up)\s*:?/i.test(trimmed);

    if (exampleHeader) {
      if (state === 'input') {
        throw new ConfigValidationError(
          `Example ${exampleCounter} has Input without Output; refusing to guess expected output.`,
        );
      }
      if (state === 'output') {
        flushOutput();
      }
      currentExampleName = exampleHeader[1] ? `example-${exampleHeader[1]}` : undefined;
      continue;
    }

    if (inputStart) {
      if (state === 'input') {
        throw new ConfigValidationError(
          `Example ${exampleCounter} has Input without Output; refusing to guess expected output.`,
        );
      }
      if (state === 'output') {
        flushOutput();
      }
      exampleCounter += 1;
      state = 'input';
      inputLines = [inputStart[1] ?? ''];
      continue;
    }

    if (outputStart) {
      if (state !== 'input') {
        throw new ConfigValidationError('Found "Output:" without a matching "Input:" line.');
      }
      state = 'output';
      outputLines = [outputStart[1] ?? ''];
      continue;
    }

    if (state === 'input') {
      if (sectionStop) {
        throw new ConfigValidationError(
          `Example ${exampleCounter} has Input without Output; refusing to guess expected output.`,
        );
      }
      inputLines.push(line);
      continue;
    }

    if (state === 'output') {
      if (sectionStop) {
        flushOutput();
        continue;
      }
      if (trimmed === '') {
        const joined = outputLines.join('\n').trim();
        if (joined.length > 0 && bracketBalanceDelta(joined) <= 0) {
          flushOutput();
        }
        continue;
      }
      outputLines.push(line);
    }
  }

  if (state === 'input') {
    throw new ConfigValidationError(
      `Example ${exampleCounter} has Input without Output; refusing to guess expected output.`,
    );
  }
  if (state === 'output') {
    flushOutput();
  }

  if (blocks.length === 0) {
    throw new ConfigValidationError(
      'No example test cases found in pasted text. Expected at least one "Input: ... / Output: ..." block.',
    );
  }

  return blocks;
}

function extractHeaderMetadata(
  proseText: string,
  expectedProblemId: number,
  input: ParseSetupPasteInput,
): {
  readonly title: string;
  readonly difficulty: Difficulty;
  readonly tags: readonly string[];
  readonly constraints: readonly string[];
  readonly description: string;
} {
  const lines = proseText.split(/\r?\n/);
  const headerLines: string[] = [];
  const descriptionLines: string[] = [];
  const constraints: string[] = [];

  let firstExampleLine = lines.length;
  let constraintsStart = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (/^(?:Example(?:\s+\d+)?|Input)\s*:?/i.test(trimmed) && firstExampleLine === lines.length) {
      firstExampleLine = i;
    }
    if (/^Constraints?\s*:?\s*$/i.test(trimmed) && constraintsStart === -1) {
      constraintsStart = i;
    }
  }

  const headerLimit = Math.min(firstExampleLine, constraintsStart === -1 ? lines.length : constraintsStart);
  for (let i = 0; i < headerLimit; i += 1) {
    headerLines.push(lines[i]!);
  }

  let parsedTitle: string | undefined;
  let parsedDifficulty: Difficulty | undefined;
  let parsedTags: string[] = [];
  let titleLineIdx = -1;
  let diffLineIdx = -1;
  let tagsLineIdx = -1;

  for (let i = 0; i < headerLines.length; i += 1) {
    const trimmed = headerLines[i]!.trim();
    if (!trimmed) {
      continue;
    }

    if (parsedTitle === undefined) {
      const numbered = /^#?\s*(\d+)\.\s+(.+?)\s*$/.exec(trimmed);
      if (numbered?.[1] && numbered[2]) {
        const foundId = Number(numbered[1]);
        if (foundId !== expectedProblemId) {
          throw new ConfigValidationError(
            `Pasted text is for problem #${foundId} ("${numbered[2]}"), which does not match requested problem #${expectedProblemId}.`,
          );
        }
        parsedTitle = numbered[2].trim();
        titleLineIdx = i;
        continue;
      }

      const explicitTitle = /^Title\s*:\s*(.+?)\s*$/i.exec(trimmed);
      if (explicitTitle?.[1]) {
        parsedTitle = explicitTitle[1].trim();
        titleLineIdx = i;
        continue;
      }
    }

    if (parsedDifficulty === undefined) {
      const diffMatch = /^(?:Difficulty\s*:\s*)?(Easy|Medium|Hard)\s*$/i.exec(trimmed);
      if (diffMatch?.[1]) {
        parsedDifficulty = DifficultySchema.parse(diffMatch[1].toLowerCase());
        diffLineIdx = i;
        continue;
      }
    }

    const tagsMatch = /^(?:Tags|Topics)\s*:\s*(.+)$/i.exec(trimmed);
    if (tagsMatch?.[1]) {
      parsedTags = tagsMatch[1]
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      tagsLineIdx = i;
      continue;
    }
  }

  for (let i = 0; i < headerLimit; i += 1) {
    if (i === titleLineIdx || i === diffLineIdx || i === tagsLineIdx) {
      continue;
    }
    descriptionLines.push(lines[i]!);
  }

  if (constraintsStart !== -1) {
    for (let i = constraintsStart + 1; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      if (!trimmed) {
        if (constraints.length > 0) {
          break;
        }
        continue;
      }
      if (/^(?:Example(?:\s+\d+)?|Follow[- ]?up|Note)\s*:?/i.test(trimmed)) {
        break;
      }
      constraints.push(trimmed.replace(/^[-*•]\s*/, '').trim());
    }
  }

  const finalTitle = input.titleOverride?.trim() || parsedTitle;
  if (!finalTitle) {
    throw new ConfigValidationError(
      `Could not determine problem title from pasted input. Include a "${expectedProblemId}. <Title>" or "Title: <Title>" line, or pass --title <title>.`,
    );
  }

  let finalDifficulty: Difficulty | undefined = parsedDifficulty;
  if (input.difficultyOverride !== undefined) {
    const parsedDiff = DifficultySchema.safeParse(input.difficultyOverride.trim().toLowerCase());
    if (!parsedDiff.success) {
      throw new ConfigValidationError(
        `Invalid difficulty "${input.difficultyOverride}". Expected one of: easy, medium, hard.`,
      );
    }
    finalDifficulty = parsedDiff.data;
  }
  if (!finalDifficulty) {
    throw new ConfigValidationError(
      'Could not determine problem difficulty (easy, medium, or hard). Include "Easy", "Medium", or "Hard" in the pasted text or pass --difficulty <level>.',
    );
  }

  const finalTags = input.tagsOverride ? [...input.tagsOverride] : parsedTags;
  const description = descriptionLines.join('\n').trim();

  return {
    title: finalTitle,
    difficulty: finalDifficulty,
    tags: finalTags,
    constraints,
    description,
  };
}

export function isArrayOrListSignatureType(type: string): boolean {
  return type.endsWith('[]') || type.startsWith('List<');
}

export function parseSetupPaste(input: ParseSetupPasteInput): ParsedSetupProblem {
  if (!Number.isInteger(input.problemId) || input.problemId <= 0) {
    throw new ConfigValidationError(
      `Problem ID must be a positive integer, received "${input.problemId}".`,
    );
  }

  if (!input.rawText || input.rawText.trim().length === 0) {
    throw new ConfigValidationError(
      'Pasted input is empty. Paste problem details or pass --from-file <path>.',
    );
  }

  const stub = inspectJavaStarterStub(input.rawText);

  let mutates = input.mutates?.trim() || undefined;
  if (stub.returnType === 'void') {
    if (!mutates) {
      if (stub.mutableParamCandidates.length === 1) {
        mutates = stub.mutableParamCandidates[0];
      } else if (stub.mutableParamCandidates.length > 1) {
        throw new ConfigValidationError(
          `Method "${stub.methodName}" returns void and has multiple mutable parameters (${stub.mutableParamCandidates.join(', ')}). Pass --mutates <param> to specify which parameter is modified in-place.`,
        );
      }
    }
  }

  const candidateSignature: ProblemSignature = {
    kind: 'function',
    className: 'Solution',
    methodName: stub.methodName,
    params: [...stub.params],
    returnType: stub.returnType,
    mutates,
  };

  const validatedSig = validateJavaSignature(candidateSignature);
  const proseText = `${input.rawText.slice(0, stub.spanStart)}\n${input.rawText.slice(stub.spanEnd)}`;

  const header = extractHeaderMetadata(proseText, input.problemId, input);
  const rawExamples = extractExampleBlocks(proseText);

  let comparisonMode: ComparisonMode = 'exact';
  if (input.mode !== undefined) {
    const modeCheck = ComparisonModeSchema.safeParse(input.mode);
    if (!modeCheck.success) {
      throw new ConfigValidationError(
        `Invalid comparison mode "${input.mode}". Expected one of: exact, unordered_array, float_tolerance, custom_json.`,
      );
    }
    comparisonMode = modeCheck.data;
  }

  const mentionsAnyOrder = /\b(?:in\s+any\s+order|any\s+order)\b/i.test(proseText);
  const suggestsUnorderedArray =
    mentionsAnyOrder && isArrayOrListSignatureType(validatedSig.effectiveReturnType);

  const examples: ParsedPasteExample[] = rawExamples.map((block) => {
    const args = parseInputArguments(block.inputText, validatedSig.params, block.index);
    const expected = parseLiteralForType(
      block.outputText,
      validatedSig.effectiveReturnType,
      `Example ${block.index} Output`,
    );
    validateSignatureLongPrecision(validatedSig, `ex-${block.index}`, args, expected);

    return {
      index: block.index,
      name: block.name,
      args,
      expected,
    };
  });

  return {
    problemId: input.problemId,
    title: header.title,
    difficulty: header.difficulty,
    tags: header.tags,
    constraints: header.constraints,
    description: header.description,
    signature: {
      kind: 'function',
      className: 'Solution',
      methodName: validatedSig.methodName,
      params: validatedSig.params.map((p) => ({ name: p.name, type: p.type })),
      returnType: validatedSig.returnType,
      ...(mutates !== undefined ? { mutates } : {}),
    },
    examples,
    suggestsUnorderedArray,
    comparisonMode,
  };
}
