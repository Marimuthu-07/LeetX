import { RemoteConversionError } from '../../core/errors.js';
import {
  parseLeetCodeHtml,
  renderHtmlNodesAsInlineText,
  type HtmlElementNode,
  type HtmlNode,
} from './leetcode-html-converter.js';

const EXACT_CONSTRAINTS_HEADING_REGEX = /^constraints?\s*:?\s*$/i;
const AMBIGUOUS_CONSTRAINTS_LABEL_REGEX = /\bconstraints?\b/i;

const CONTAINER_BLOCK_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'div',
  'section',
  'article',
  'ul',
  'ol',
  'pre',
  'blockquote',
  'table',
  'hr',
  'dl',
  'figure',
  'figcaption',
  'details',
  'summary',
  'center',
]);

const LABEL_FORMATTING_TAGS = new Set(['strong', 'b', 'em', 'i', 'u', 'span']);

function hasBlockChild(node: HtmlElementNode): boolean {
  return node.children.some(
    (child) => child.kind === 'element' && CONTAINER_BLOCK_TAGS.has(child.tag),
  );
}

function flattenTopLevelBlocks(nodes: readonly HtmlNode[]): readonly HtmlElementNode[] {
  const out: HtmlElementNode[] = [];
  for (const node of nodes) {
    if (node.kind !== 'element') {
      continue;
    }
    if (
      (node.tag === 'div' || node.tag === 'section' || node.tag === 'article' || node.tag === 'center') &&
      hasBlockChild(node)
    ) {
      out.push(...flattenTopLevelBlocks(node.children));
    } else {
      out.push(node);
    }
  }
  return out;
}

function getElementPlainText(node: HtmlElementNode): string {
  return renderHtmlNodesAsInlineText(node.children, { stripCodeMarkers: true })
    .replace(/\s+/g, ' ')
    .trim();
}

function isPurelyFormattedEmphasisLabel(node: HtmlElementNode): boolean {
  if (LABEL_FORMATTING_TAGS.has(node.tag) && node.tag !== 'span') {
    return true;
  }
  const significantChildren = node.children.filter(
    (child) => !(child.kind === 'text' && child.text.trim().length === 0),
  );
  if (significantChildren.length === 0) {
    return false;
  }
  return significantChildren.every((child) => {
    if (child.kind !== 'element') {
      return false;
    }
    if (child.tag === 'span') {
      return isPurelyFormattedEmphasisLabel(child);
    }
    return LABEL_FORMATTING_TAGS.has(child.tag);
  });
}

function classifyHeadingOrLabel(node: HtmlElementNode): 'exact' | 'ambiguous' | 'none' {
  const text = getElementPlainText(node);
  if (text.length === 0) {
    return 'none';
  }

  if (/^h[1-6]$/.test(node.tag)) {
    if (EXACT_CONSTRAINTS_HEADING_REGEX.test(text)) {
      return 'exact';
    }
    return AMBIGUOUS_CONSTRAINTS_LABEL_REGEX.test(text) ? 'ambiguous' : 'none';
  }

  const isStandaloneContainer =
    node.tag === 'p' ||
    node.tag === 'div' ||
    node.tag === 'section' ||
    node.tag === 'article' ||
    node.tag === 'center' ||
    node.tag === 'strong' ||
    node.tag === 'b' ||
    node.tag === 'em' ||
    node.tag === 'i' ||
    node.tag === 'u';

  if (!isStandaloneContainer) {
    return 'none';
  }

  if (EXACT_CONSTRAINTS_HEADING_REGEX.test(text)) {
    return 'exact';
  }

  // Only treat non-exact text mentioning "constraint(s)" as an ambiguous heading when
  // it is formatted exclusively as a short heading/emphasis label (e.g. `<strong>Notes and Constraints:</strong>`),
  // never when it is ordinary prose (e.g. `<p>Solve under the given constraints:</p>`).
  if (
    AMBIGUOUS_CONSTRAINTS_LABEL_REGEX.test(text) &&
    isPurelyFormattedEmphasisLabel(node) &&
    text.length <= 50 &&
    !text.endsWith('.')
  ) {
    const wordCount = text.replace(/:$/, '').split(/\s+/).filter(Boolean).length;
    if (wordCount <= 5) {
      return 'ambiguous';
    }
  }

  return 'none';
}

function isBlankBlock(node: HtmlElementNode): boolean {
  if (node.tag === 'br' || node.tag === 'hr') {
    return true;
  }
  if (node.tag === 'p' || node.tag === 'span' || node.tag === 'div') {
    return getElementPlainText(node).length === 0;
  }
  return false;
}

function extractListItems(listNode: HtmlElementNode): readonly string[] {
  const constraints: string[] = [];

  for (const child of listNode.children) {
    if (child.kind !== 'element' || child.tag !== 'li') {
      continue;
    }

    const hasUnsupportedNestedList = child.children.some(
      (grandChild) =>
        grandChild.kind === 'element' &&
        (grandChild.tag === 'ul' || grandChild.tag === 'ol' || grandChild.tag === 'pre' || grandChild.tag === 'table'),
    );
    if (hasUnsupportedNestedList) {
      throw new RemoteConversionError(
        'leetcode',
        'constraints',
        'Constraint items contain unsupported nested lists or code blocks.',
      );
    }

    const text = renderHtmlNodesAsInlineText(child.children, { stripCodeMarkers: true })
      .replace(/[ \t\r\n]+/g, ' ')
      .trim();
    if (text.length === 0) {
      throw new RemoteConversionError(
        'leetcode',
        'constraints',
        'Constraints list contains an empty item.',
      );
    }
    constraints.push(text);
  }

  return constraints;
}

/**
 * Extracts validated constraint strings from a parsed LeetCode HTML AST.
 * Rejects missing, empty, non-list, or ambiguous constraint sections rather than guessing.
 */
export function extractConstraintsFromHtmlAst(ast: readonly HtmlNode[]): readonly string[] {
  const blocks = flattenTopLevelBlocks(ast);
  const candidateIndices: number[] = [];

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const kind = classifyHeadingOrLabel(block);
    if (kind === 'exact') {
      candidateIndices.push(i);
    } else if (kind === 'ambiguous') {
      throw new RemoteConversionError(
        'leetcode',
        'constraints',
        'Ambiguous constraints heading encountered in problem HTML.',
      );
    }
  }

  if (candidateIndices.length === 0) {
    throw new RemoteConversionError(
      'leetcode',
      'constraints',
      'Could not find a Constraints section in problem HTML.',
    );
  }
  if (candidateIndices.length > 1) {
    throw new RemoteConversionError(
      'leetcode',
      'constraints',
      'Multiple Constraints sections found in problem HTML.',
    );
  }

  let nextIdx = candidateIndices[0]! + 1;
  while (nextIdx < blocks.length && isBlankBlock(blocks[nextIdx]!)) {
    nextIdx += 1;
  }

  const listBlock = blocks[nextIdx];
  if (!listBlock || (listBlock.tag !== 'ul' && listBlock.tag !== 'ol')) {
    throw new RemoteConversionError(
      'leetcode',
      'constraints',
      'Expected a list of constraints immediately following the Constraints heading.',
    );
  }

  const constraints = extractListItems(listBlock);
  if (constraints.length === 0) {
    throw new RemoteConversionError(
      'leetcode',
      'constraints',
      'Constraints list contains no constraint items.',
    );
  }

  return constraints;
}

/**
 * Parses problem HTML and extracts validated constraint lines conservatively.
 */
export function extractLeetCodeConstraints(html: string): readonly string[] {
  return extractConstraintsFromHtmlAst(parseLeetCodeHtml(html));
}
