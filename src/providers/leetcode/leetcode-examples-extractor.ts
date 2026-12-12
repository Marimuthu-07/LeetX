import { RemoteConversionError } from '../../core/errors.js';
import {
  parseLeetCodeHtml,
  renderHtmlNodesAsInlineText,
  type HtmlElementNode,
  type HtmlNode,
} from './leetcode-html-converter.js';

export interface ExtractedLeetCodeExample {
  readonly index: number;
  readonly name: string;
  readonly inputText: string;
  readonly outputText: string;
  readonly explanation?: string | undefined;
}

const EXAMPLE_HEADER_REGEX = /^Example(?:\s+(\d+))?\s*:?\s*$/i;
const INPUT_LINE_REGEX = /^Input\s*:(.*)$/i;
const OUTPUT_LINE_REGEX = /^Output\s*:(.*)$/i;
const EXPLANATION_LINE_REGEX = /^Explanation\s*:(.*)$/i;
const STOP_SECTION_REGEX = /^(?:Constraints?|Follow[- ]?up|Note|Notes)\s*(?::|$)/i;

interface LineUnit {
  readonly text: string;
  readonly isImageOnly: boolean;
  readonly blockBoundaryAfter: boolean;
}

function extractPreLines(nodes: readonly HtmlNode[]): string {
  const parts: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'text') {
      parts.push(node.text.replace(/\r\n?/g, '\n'));
      continue;
    }
    if (node.tag === 'br') {
      parts.push('\n');
      continue;
    }
    if (node.tag === 'sup') {
      parts.push(`^${extractPreLines(node.children).trim()}`);
      continue;
    }
    if (node.tag === 'sub') {
      parts.push(`_${extractPreLines(node.children).trim()}`);
      continue;
    }
    parts.push(extractPreLines(node.children));
  }
  return parts.join('');
}

function isImageOnlyElement(node: HtmlElementNode): boolean {
  if (node.tag === 'img') {
    return true;
  }
  if (node.children.length === 0) {
    return false;
  }
  let sawImg = false;
  for (const child of node.children) {
    if (child.kind === 'text') {
      if (child.text.trim().length > 0) {
        return false;
      }
      continue;
    }
    if (!isImageOnlyElement(child)) {
      return false;
    }
    sawImg = true;
  }
  return sawImg;
}

function collectLineUnits(nodes: readonly HtmlNode[]): LineUnit[] {
  const units: LineUnit[] = [];

  for (const node of nodes) {
    if (node.kind !== 'element') {
      continue;
    }

    if (node.tag === 'div' || node.tag === 'section' || node.tag === 'article') {
      units.push(...collectLineUnits(node.children));
      if (units.length > 0) {
        const last = units[units.length - 1]!;
        units[units.length - 1] = { ...last, blockBoundaryAfter: true };
      }
      continue;
    }

    if (isImageOnlyElement(node)) {
      units.push({ text: '', isImageOnly: true, blockBoundaryAfter: false });
      continue;
    }

    if (node.tag === 'pre') {
      const rawLines = extractPreLines(node.children).split('\n');
      rawLines.forEach((rawLine, idx) => {
        units.push({
          text: rawLine,
          isImageOnly: false,
          blockBoundaryAfter: idx === rawLines.length - 1,
        });
      });
      continue;
    }

    if (node.tag === 'hr') {
      units.push({ text: '---', isImageOnly: false, blockBoundaryAfter: true });
      continue;
    }

    const rendered = renderHtmlNodesAsInlineText(node.children, { stripCodeMarkers: true });
    const splitLines = rendered.split(/\r?\n/);
    splitLines.forEach((line, idx) => {
      units.push({
        text: line,
        isImageOnly: false,
        blockBoundaryAfter: idx === splitLines.length - 1,
      });
    });
  }

  return units;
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
    if (ch === '[' || ch === '{' || ch === '(') {
      depth += 1;
    } else if (ch === ']' || ch === '}' || ch === ')') {
      depth -= 1;
    }
  }
  return depth;
}

/**
 * Extracts ordered `(Input, Output, Explanation?)` example blocks from a parsed LeetCode
 * HTML AST. Never reads `exampleTestcases` and fails explicitly on incomplete or ambiguous examples.
 */
export function extractExamplesFromHtmlAst(
  ast: readonly HtmlNode[],
): readonly ExtractedLeetCodeExample[] {
  const units = collectLineUnits(ast);
  const examples: ExtractedLeetCodeExample[] = [];
  const seenNumbers = new Set<number>();

  type State = 'idle' | 'expecting_input' | 'in_input' | 'in_output' | 'in_explanation';
  let state: State = 'idle';
  let awaitingOptionalExplanation = false;
  let pendingNumber: number | undefined;
  let lastExplicitNumber = 0;
  let inputLines: string[] = [];
  let outputLines: string[] = [];
  let explanationLines: string[] = [];

  const finalizeCurrent = (): void => {
    const outputText = outputLines.join('\n').trim();
    if (outputText.length === 0) {
      throw new RemoteConversionError(
        'leetcode',
        'examples',
        `Example ${examples.length + 1} has an empty Output value.`,
      );
    }

    const index = examples.length + 1;
    const labelNumber = pendingNumber ?? index;
    const explanation = explanationLines.join('\n').trim();
    examples.push({
      index,
      name: `example-${labelNumber}`,
      inputText: inputLines.join('\n').trim(),
      outputText,
      ...(explanation.length > 0 ? { explanation } : {}),
    });

    state = 'idle';
    awaitingOptionalExplanation = false;
    pendingNumber = undefined;
    inputLines = [];
    outputLines = [];
    explanationLines = [];
  };

  for (const unit of units) {
    if (unit.isImageOnly) {
      continue;
    }

    const trimmed = unit.text.trim();
    const exampleHeader = EXAMPLE_HEADER_REGEX.exec(trimmed);
    const inputMatch = INPUT_LINE_REGEX.exec(trimmed);
    const outputMatch = OUTPUT_LINE_REGEX.exec(trimmed);
    const explanationMatch = EXPLANATION_LINE_REGEX.exec(trimmed);
    const isStopSection = STOP_SECTION_REGEX.test(trimmed) || trimmed === '---';

    if (exampleHeader) {
      if (state === 'expecting_input' || state === 'in_input') {
        throw new RemoteConversionError(
          'leetcode',
          'examples',
          `Example ${examples.length + 1} is incomplete before the next example heading.`,
        );
      }
      if (state === 'in_output' || state === 'in_explanation') {
        finalizeCurrent();
      }

      if (exampleHeader[1]) {
        const parsedNum = Number.parseInt(exampleHeader[1], 10);
        if (!Number.isInteger(parsedNum) || parsedNum <= 0) {
          throw new RemoteConversionError('leetcode', 'examples', 'Invalid example number.');
        }
        if (seenNumbers.has(parsedNum) || parsedNum <= lastExplicitNumber) {
          throw new RemoteConversionError(
            'leetcode',
            'examples',
            `Duplicate or out-of-order Example ${parsedNum} heading.`,
          );
        }
        seenNumbers.add(parsedNum);
        lastExplicitNumber = parsedNum;
        pendingNumber = parsedNum;
      } else {
        pendingNumber = undefined;
      }
      state = 'expecting_input';
      continue;
    }

    if (isStopSection) {
      if (state === 'expecting_input' || state === 'in_input') {
        throw new RemoteConversionError(
          'leetcode',
          'examples',
          `Example ${examples.length + 1} is missing an Output section.`,
        );
      }
      if (state === 'in_output' || state === 'in_explanation') {
        finalizeCurrent();
      }
      continue;
    }

    if (inputMatch) {
      if (state === 'in_input') {
        throw new RemoteConversionError(
          'leetcode',
          'examples',
          `Example ${examples.length + 1} has Input without Output.`,
        );
      }
      if (state === 'in_output' || state === 'in_explanation') {
        finalizeCurrent();
      }
      state = 'in_input';
      const rest = (inputMatch[1] ?? '').trim();
      inputLines = rest.length > 0 ? [rest] : [];
      continue;
    }

    if (outputMatch) {
      if (state !== 'in_input') {
        throw new RemoteConversionError(
          'leetcode',
          'examples',
          'Found Output label without a preceding Input section.',
        );
      }
      state = 'in_output';
      const rest = (outputMatch[1] ?? '').trim();
      outputLines = rest.length > 0 ? [rest] : [];
      awaitingOptionalExplanation =
        unit.blockBoundaryAfter &&
        outputLines.length > 0 &&
        bracketBalanceDelta(outputLines.join('\n')) <= 0;
      continue;
    }

    if (explanationMatch) {
      if (state !== 'in_output') {
        throw new RemoteConversionError(
          'leetcode',
          'examples',
          'Found Explanation label outside an active Output section.',
        );
      }
      state = 'in_explanation';
      awaitingOptionalExplanation = false;
      const rest = (explanationMatch[1] ?? '').trim();
      explanationLines = rest.length > 0 ? [rest] : [];
      if (unit.blockBoundaryAfter && explanationLines.length > 0) {
        finalizeCurrent();
      }
      continue;
    }

    if (state === 'expecting_input') {
      if (trimmed.length === 0) {
        continue;
      }
      throw new RemoteConversionError(
        'leetcode',
        'examples',
        `Example ${examples.length + 1} is missing an Input section.`,
      );
    }

    if (state === 'in_input') {
      if (trimmed.length > 0) {
        inputLines.push(trimmed);
      }
      continue;
    }

    if (state === 'in_output') {
      if (awaitingOptionalExplanation) {
        if (trimmed.length === 0) {
          continue;
        }
        // Output block has already closed and the next non-empty block is not an Explanation:
        // finalize the example before unrelated prose so it never leaks into outputText.
        finalizeCurrent();
        continue;
      }

      if (trimmed.length === 0) {
        const joined = outputLines.join('\n').trim();
        if (unit.blockBoundaryAfter && joined.length > 0 && bracketBalanceDelta(joined) <= 0) {
          awaitingOptionalExplanation = true;
        }
        continue;
      }

      outputLines.push(trimmed);
      if (unit.blockBoundaryAfter && bracketBalanceDelta(outputLines.join('\n')) <= 0) {
        awaitingOptionalExplanation = true;
      }
      continue;
    }

    if (state === 'in_explanation') {
      if (trimmed.length === 0) {
        finalizeCurrent();
        continue;
      }
      explanationLines.push(trimmed);
      if (unit.blockBoundaryAfter) {
        finalizeCurrent();
      }
    }
  }

  if (state === 'expecting_input' || state === 'in_input') {
    throw new RemoteConversionError(
      'leetcode',
      'examples',
      `Example ${examples.length + 1} is missing a complete Input/Output pair.`,
    );
  }
  if (state === 'in_output' || state === 'in_explanation') {
    finalizeCurrent();
  }

  if (examples.length === 0) {
    throw new RemoteConversionError(
      'leetcode',
      'examples',
      'No examples were found in problem HTML.',
    );
  }

  return examples;
}

/**
 * Parses problem HTML and extracts ordered raw examples.
 */
export function extractLeetCodeExamples(html: string): readonly ExtractedLeetCodeExample[] {
  return extractExamplesFromHtmlAst(parseLeetCodeHtml(html));
}
