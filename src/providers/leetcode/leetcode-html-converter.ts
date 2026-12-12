import { RemoteConversionError } from '../../core/errors.js';

export interface HtmlTextNode {
  readonly kind: 'text';
  readonly text: string;
}

export interface HtmlElementNode {
  readonly kind: 'element';
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly HtmlNode[];
}

export type HtmlNode = HtmlTextNode | HtmlElementNode;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  deg: '°',
  le: '≤',
  ge: '≥',
  ne: '≠',
  asymp: '≈',
  equiv: '≡',
  times: '×',
  divide: '÷',
  minus: '-',
  plusmn: '±',
  infin: '∞',
  larr: '←',
  rarr: '→',
  uarr: '↑',
  darr: '↓',
  harr: '↔',
  lArr: '⇐',
  rArr: '⇒',
  sum: '∑',
  prod: '∏',
  radic: '√',
  isin: '∈',
  notin: '∉',
  sub: '⊂',
  sup: '⊃',
  sube: '⊆',
  supe: '⊇',
  cap: '∩',
  cup: '∪',
  and: '∧',
  or: '∨',
  forall: '∀',
  exist: '∃',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  theta: 'θ',
  lambda: 'λ',
  mu: 'μ',
  pi: 'π',
  sigma: 'σ',
  phi: 'φ',
  omega: 'ω',
};

const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const STRIPPED_RAW_ELEMENTS = new Set(['script', 'style', 'noscript', 'template']);
const STRIPPED_ACTIVE_ELEMENTS = new Set([
  'iframe',
  'object',
  'embed',
  'applet',
  'form',
  'button',
  'select',
  'textarea',
  'input',
]);
const UNSUPPORTED_STRUCTURE_ELEMENTS = new Set(['svg', 'math', 'video', 'audio', 'canvas']);
const SUPPORTED_HTML_ELEMENTS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'div',
  'span',
  'br',
  'hr',
  'strong',
  'b',
  'em',
  'i',
  's',
  'del',
  'u',
  'ins',
  'code',
  'var',
  'kbd',
  'samp',
  'tt',
  'pre',
  'ul',
  'ol',
  'li',
  'a',
  'img',
  'blockquote',
  'sup',
  'sub',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'colgroup',
  'col',
  'caption',
  'tr',
  'th',
  'td',
  'dl',
  'dt',
  'dd',
  'section',
  'article',
  'figure',
  'figcaption',
  'details',
  'summary',
  'center',
  'font',
  'big',
  'small',
  'mark',
  'wbr',
]);

const BLOCK_ELEMENTS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'div',
  'pre',
  'ul',
  'ol',
  'blockquote',
  'table',
  'hr',
  'dl',
  'section',
  'article',
  'figure',
  'figcaption',
  'details',
  'summary',
  'center',
]);

function isTagNameStart(ch: string | undefined): boolean {
  return ch !== undefined && /[a-zA-Z]/.test(ch);
}

/**
 * Safely decodes HTML named, decimal, and hexadecimal character references without
 * executing scripts or emitting surrogate/control code points.
 */
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const codePoint = Number.parseInt(entity.slice(2), 16);
      if (isValidSafeCodePoint(codePoint)) {
        return codePoint === 0xa0 ? ' ' : String.fromCodePoint(codePoint);
      }
      return full;
    }
    if (entity.startsWith('#')) {
      const codePoint = Number.parseInt(entity.slice(1), 10);
      if (isValidSafeCodePoint(codePoint)) {
        return codePoint === 0xa0 ? ' ' : String.fromCodePoint(codePoint);
      }
      return full;
    }
    return NAMED_ENTITIES[entity] ?? NAMED_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function isValidSafeCodePoint(codePoint: number): boolean {
  if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
    return false;
  }
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
    return false;
  }
  return true;
}

const CONTROL_OR_NEWLINE_REGEX = /[\u0000-\u001f\u007f]/;

/**
 * Validates and normalizes a URL for Markdown link/image emission.
 * Rejects control characters/newlines and disallowed schemes (`javascript:`, `vbscript:`, `data:`),
 * and encodes parentheses/spaces so the final emitted URL never breaks Markdown syntax.
 */
function normalizeSafeMarkdownUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) {
    return null;
  }

  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // Always check scheme on whitespace/control-stripped text first to block obfuscated schemes.
  const schemeCandidate = trimmed.replace(/[\u0000-\u0020\u007f]+/g, '');
  if (schemeCandidate.length === 0) {
    return null;
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(schemeCandidate);
  if (schemeMatch?.[1]) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'https' && scheme !== 'http' && scheme !== 'mailto') {
      return null;
    }
  }

  // Reject URLs containing embedded newlines or control characters rather than silently mutating them.
  if (CONTROL_OR_NEWLINE_REGEX.test(trimmed)) {
    return null;
  }

  const normalized = trimmed
    .replace(/ /g, '%20')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');

  // Re-validate the exact final URL that will be emitted.
  if (CONTROL_OR_NEWLINE_REGEX.test(normalized) || /[\s()]/.test(normalized)) {
    return null;
  }
  const finalSchemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(normalized);
  if (finalSchemeMatch?.[1]) {
    const finalScheme = finalSchemeMatch[1].toLowerCase();
    if (finalScheme !== 'https' && finalScheme !== 'http' && finalScheme !== 'mailto') {
      return null;
    }
  }

  return normalized;
}

interface ParsedOpenTag {
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly selfClosing: boolean;
  readonly nextIndex: number;
}

function parseStartTag(html: string, startIndex: number): ParsedOpenTag {
  let i = startIndex + 1;
  while (i < html.length && /[a-zA-Z0-9:-]/.test(html[i]!)) {
    i += 1;
  }
  const tag = html.slice(startIndex + 1, i).toLowerCase();
  if (tag.length === 0) {
    throw new RemoteConversionError('leetcode', 'html', 'Malformed HTML: empty tag name.');
  }

  const attrs: Record<string, string> = {};
  while (i < html.length) {
    while (i < html.length && /\s/.test(html[i]!)) {
      i += 1;
    }
    if (i >= html.length) {
      throw new RemoteConversionError('leetcode', 'html', 'Malformed HTML: unclosed opening tag.');
    }
    if (html[i] === '>') {
      return { tag, attrs, selfClosing: false, nextIndex: i + 1 };
    }
    if (html[i] === '/' && html[i + 1] === '>') {
      return { tag, attrs, selfClosing: true, nextIndex: i + 2 };
    }

    const attrNameStart = i;
    while (i < html.length && !/[\s=/>]/.test(html[i]!)) {
      i += 1;
    }
    const attrName = html.slice(attrNameStart, i).toLowerCase();
    if (attrName.length === 0) {
      throw new RemoteConversionError('leetcode', 'html', 'Malformed HTML: invalid tag attribute.');
    }

    while (i < html.length && /\s/.test(html[i]!)) {
      i += 1;
    }

    let attrVal = '';
    if (html[i] === '=') {
      i += 1;
      while (i < html.length && /\s/.test(html[i]!)) {
        i += 1;
      }
      if (i >= html.length) {
        throw new RemoteConversionError(
          'leetcode',
          'html',
          'Malformed HTML: truncated attribute value.',
        );
      }
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        i += 1;
        const valStart = i;
        while (i < html.length && html[i] !== quote) {
          i += 1;
        }
        if (i >= html.length) {
          throw new RemoteConversionError(
            'leetcode',
            'html',
            'Malformed HTML: unterminated attribute quote.',
          );
        }
        attrVal = decodeHtmlEntities(html.slice(valStart, i));
        i += 1;
      } else {
        const valStart = i;
        while (i < html.length && !/[\s>]/.test(html[i]!)) {
          i += 1;
        }
        attrVal = decodeHtmlEntities(html.slice(valStart, i));
      }
    }

    // Drop inline event-handler attributes (`onload`, `onclick`, etc.).
    if (!attrName.startsWith('on')) {
      attrs[attrName] = attrVal;
    }
  }

  throw new RemoteConversionError('leetcode', 'html', 'Malformed HTML: unclosed opening tag.');
}

interface MutableElementFrame {
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly children: HtmlNode[];
}

function appendText(target: HtmlNode[], text: string): void {
  if (text.length === 0) {
    return;
  }
  const last = target[target.length - 1];
  if (last && last.kind === 'text') {
    target[target.length - 1] = { kind: 'text', text: last.text + text };
    return;
  }
  target.push({ kind: 'text', text });
}

function findRawClosingTag(html: string, fromIndex: number, tag: string): number {
  const closeRegex = new RegExp(`<\\/${tag}\\s*>`, 'ig');
  closeRegex.lastIndex = fromIndex;
  const match = closeRegex.exec(html);
  if (!match) {
    throw new RemoteConversionError(
      'leetcode',
      'html',
      `Malformed HTML: unclosed "${tag}" element.`,
    );
  }
  return closeRegex.lastIndex;
}

/**
 * Parses sanitized LeetCode HTML into a validated AST, removing `<script>`, `<style>`,
 * and active embedded content and rejecting malformed or unsupported HTML structures.
 */
export function parseLeetCodeHtml(html: string): readonly HtmlNode[] {
  const rootChildren: HtmlNode[] = [];
  const stack: MutableElementFrame[] = [];
  let strippedActiveDepth = 0;
  let activeStrippedTag: string | null = null;
  let i = 0;

  const currentChildren = (): HtmlNode[] =>
    stack.length > 0 ? stack[stack.length - 1]!.children : rootChildren;

  while (i < html.length) {
    const ltIndex = html.indexOf('<', i);
    if (ltIndex === -1) {
      if (strippedActiveDepth === 0) {
        appendText(currentChildren(), decodeHtmlEntities(html.slice(i)));
      }
      break;
    }

    if (ltIndex > i && strippedActiveDepth === 0) {
      appendText(currentChildren(), decodeHtmlEntities(html.slice(i, ltIndex)));
    }

    if (html.startsWith('<!--', ltIndex)) {
      const commentEnd = html.indexOf('-->', ltIndex + 4);
      if (commentEnd === -1) {
        throw new RemoteConversionError('leetcode', 'html', 'Malformed HTML: unclosed comment.');
      }
      i = commentEnd + 3;
      continue;
    }

    // Closing tag
    if (html[ltIndex + 1] === '/' && isTagNameStart(html[ltIndex + 2])) {
      const gtIndex = html.indexOf('>', ltIndex + 2);
      if (gtIndex === -1) {
        throw new RemoteConversionError('leetcode', 'html', 'Malformed HTML: unclosed closing tag.');
      }
      const closeTag = html
        .slice(ltIndex + 2, gtIndex)
        .trim()
        .toLowerCase();
      if (!/^[a-z0-9:-]+$/.test(closeTag)) {
        throw new RemoteConversionError('leetcode', 'html', 'Malformed HTML: invalid closing tag.');
      }

      if (strippedActiveDepth > 0) {
        if (closeTag === activeStrippedTag) {
          strippedActiveDepth -= 1;
          if (strippedActiveDepth === 0) {
            activeStrippedTag = null;
          }
        }
        i = gtIndex + 1;
        continue;
      }

      if (VOID_ELEMENTS.has(closeTag)) {
        i = gtIndex + 1;
        continue;
      }

      const top = stack.pop();
      if (!top || top.tag !== closeTag) {
        throw new RemoteConversionError(
          'leetcode',
          'html',
          `Malformed HTML: mismatched closing tag "${closeTag}".`,
        );
      }

      const node: HtmlElementNode = {
        kind: 'element',
        tag: top.tag,
        attrs: top.attrs,
        children: top.children,
      };
      currentChildren().push(node);
      i = gtIndex + 1;
      continue;
    }

    // Non-tag literal '<' (e.g., unescaped "1 < n" math expressions)
    if (!isTagNameStart(html[ltIndex + 1])) {
      if (strippedActiveDepth === 0) {
        appendText(currentChildren(), '<');
      }
      i = ltIndex + 1;
      continue;
    }

    const parsedTag = parseStartTag(html, ltIndex);
    const { tag, attrs, selfClosing, nextIndex } = parsedTag;

    if (UNSUPPORTED_STRUCTURE_ELEMENTS.has(tag)) {
      throw new RemoteConversionError(
        'leetcode',
        'html',
        `Unsupported HTML element "${tag}" cannot be converted safely.`,
      );
    }

    if (STRIPPED_RAW_ELEMENTS.has(tag)) {
      i = selfClosing ? nextIndex : findRawClosingTag(html, nextIndex, tag);
      continue;
    }

    if (STRIPPED_ACTIVE_ELEMENTS.has(tag)) {
      if (!selfClosing && !VOID_ELEMENTS.has(tag)) {
        if (strippedActiveDepth === 0) {
          activeStrippedTag = tag;
        }
        if (activeStrippedTag === tag) {
          strippedActiveDepth += 1;
        }
      }
      i = nextIndex;
      continue;
    }

    if (strippedActiveDepth > 0) {
      i = nextIndex;
      continue;
    }

    if (!SUPPORTED_HTML_ELEMENTS.has(tag)) {
      throw new RemoteConversionError(
        'leetcode',
        'html',
        `Unsupported HTML element "${tag}" cannot be converted safely.`,
      );
    }

    if ((tag === 'td' || tag === 'th') && (hasSpanGreaterThanOne(attrs['colspan']) || hasSpanGreaterThanOne(attrs['rowspan']))) {
      throw new RemoteConversionError(
        'leetcode',
        'html',
        'Tables with merged cells (colspan/rowspan) are not supported.',
      );
    }

    if (selfClosing || VOID_ELEMENTS.has(tag)) {
      currentChildren().push({
        kind: 'element',
        tag,
        attrs,
        children: [],
      });
      i = nextIndex;
      continue;
    }

    stack.push({ tag, attrs, children: [] });
    i = nextIndex;
  }

  if (strippedActiveDepth > 0) {
    throw new RemoteConversionError(
      'leetcode',
      'html',
      `Malformed HTML: unclosed "${activeStrippedTag}" element.`,
    );
  }

  if (stack.length > 0) {
    throw new RemoteConversionError(
      'leetcode',
      'html',
      `Malformed HTML: unclosed "${stack[stack.length - 1]!.tag}" element.`,
    );
  }

  return rootChildren;
}

function hasSpanGreaterThanOne(raw: string | undefined): boolean {
  if (!raw) {
    return false;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 1;
}

function formatScriptToken(marker: '^' | '_', text: string): string {
  const clean = text.trim();
  if (clean.length === 0) {
    return '';
  }
  if (/^[a-zA-Z0-9-]+$/.test(clean)) {
    return `${marker}${clean}`;
  }
  return `${marker}{${clean}}`;
}

function wrapInlineCode(text: string): string {
  if (text.length === 0) {
    return '';
  }
  if (!text.includes('`')) {
    return `\`${text}\``;
  }
  const fence = text.includes('``') ? '```' : '``';
  const padded = text.startsWith('`') || text.endsWith('`') ? ` ${text} ` : text;
  return `${fence}${padded}${fence}`;
}

function escapeProseInlineHtml(text: string): string {
  // Escape tag-like/comment/PI sequences decoded from HTML entities so Markdown prose
  // never emits active inline HTML, while preserving math comparisons (`1 < n`, `1 <= n`, `x > 0`).
  return text.replace(
    /<(\/?[a-zA-Z][^\n>]*|!--[\s\S]*?--|![^\n>]*|\?[^\n>]*)>|(<)(?=[a-zA-Z!/\?])/g,
    (full, completeTag?: string, unclosedLt?: string) => {
      if (completeTag !== undefined) {
        return `\\<${completeTag}\\>`;
      }
      if (unclosedLt !== undefined) {
        return '\\<';
      }
      return full;
    },
  );
}

function wrapWithEdgeWhitespace(
  rawInner: string,
  wrap: (core: string) => string,
): string {
  if (rawInner.length === 0) {
    return '';
  }
  const leading = /^\s+/.test(rawInner) ? ' ' : '';
  const trailing = /\s+$/.test(rawInner) ? ' ' : '';
  const core = rawInner.trim();
  if (core.length === 0) {
    return leading.length > 0 || trailing.length > 0 ? ' ' : '';
  }
  return `${leading}${wrap(core)}${trailing}`;
}

export interface InlineRenderOptions {
  readonly stripCodeMarkers?: boolean | undefined;
  readonly insideCode?: boolean | undefined;
}

/**
 * Renders an inline slice of parsed HTML nodes into Markdown or plain text (preserving
 * `<sup>`/`<sub>` math notation, word-boundary spacing, and escaped tag-like text in prose).
 */
export function renderHtmlNodesAsInlineText(
  nodes: readonly HtmlNode[],
  options: InlineRenderOptions = {},
): string {
  const parts: string[] = [];

  for (const node of nodes) {
    if (node.kind === 'text') {
      if (options.insideCode) {
        parts.push(node.text);
      } else {
        const normalizedSpace = node.text.replace(/[ \t\r\n]+/g, ' ');
        parts.push(
          options.stripCodeMarkers ? normalizedSpace : escapeProseInlineHtml(normalizedSpace),
        );
      }
      continue;
    }

    switch (node.tag) {
      case 'br':
        parts.push('\n');
        break;
      case 'wbr':
        break;
      case 'sup': {
        const inner = renderHtmlNodesAsInlineText(node.children, options).trim();
        parts.push(formatScriptToken('^', inner));
        break;
      }
      case 'sub': {
        const inner = renderHtmlNodesAsInlineText(node.children, options).trim();
        parts.push(formatScriptToken('_', inner));
        break;
      }
      case 'code':
      case 'var':
      case 'kbd':
      case 'samp':
      case 'tt': {
        const rawInner = renderHtmlNodesAsInlineText(node.children, {
          ...options,
          insideCode: true,
        });
        if (options.stripCodeMarkers || options.insideCode) {
          parts.push(wrapWithEdgeWhitespace(rawInner, (core) => core));
        } else {
          parts.push(wrapWithEdgeWhitespace(rawInner, wrapInlineCode));
        }
        break;
      }
      case 'strong':
      case 'b': {
        const rawInner = renderHtmlNodesAsInlineText(node.children, options);
        parts.push(
          options.stripCodeMarkers || options.insideCode
            ? rawInner
            : wrapWithEdgeWhitespace(rawInner, (core) => `**${core}**`),
        );
        break;
      }
      case 'em':
      case 'i': {
        const rawInner = renderHtmlNodesAsInlineText(node.children, options);
        parts.push(
          options.stripCodeMarkers || options.insideCode
            ? rawInner
            : wrapWithEdgeWhitespace(rawInner, (core) => `*${core}*`),
        );
        break;
      }
      case 's':
      case 'del': {
        const rawInner = renderHtmlNodesAsInlineText(node.children, options);
        parts.push(
          options.stripCodeMarkers || options.insideCode
            ? rawInner
            : wrapWithEdgeWhitespace(rawInner, (core) => `~~${core}~~`),
        );
        break;
      }
      case 'a': {
        const label = renderHtmlNodesAsInlineText(node.children, options).trim();
        const safeHref = normalizeSafeMarkdownUrl(node.attrs['href']);
        if (safeHref !== null) {
          const escapedLabel = (label.length > 0 ? label : safeHref)
            .replace(/\[/g, '\\[')
            .replace(/\]/g, '\\]');
          parts.push(options.stripCodeMarkers ? (label || safeHref) : `[${escapedLabel}](${safeHref})`);
        } else if (label.length > 0) {
          parts.push(label);
        }
        break;
      }
      case 'img': {
        const safeSrc = normalizeSafeMarkdownUrl(node.attrs['src']);
        if (safeSrc !== null && !options.stripCodeMarkers) {
          const alt = (node.attrs['alt'] ?? '')
            .replace(/[\r\n]+/g, ' ')
            .replace(/\[/g, '\\[')
            .replace(/\]/g, '\\]')
            .trim();
          parts.push(`![${alt}](${safeSrc})`);
        }
        break;
      }
      default:
        parts.push(renderHtmlNodesAsInlineText(node.children, options));
        break;
    }
  }

  const joined = parts.join('');
  if (options.insideCode) {
    return joined;
  }
  return joined
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n');
}

function extractPreformattedText(nodes: readonly HtmlNode[]): string {
  const parts: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'text') {
      parts.push(node.text.replace(/\r\n?/g, '\n'));
      continue;
    }
    switch (node.tag) {
      case 'br':
        parts.push('\n');
        break;
      case 'sup':
        parts.push(formatScriptToken('^', extractPreformattedText(node.children)));
        break;
      case 'sub':
        parts.push(formatScriptToken('_', extractPreformattedText(node.children)));
        break;
      default:
        parts.push(extractPreformattedText(node.children));
        break;
    }
  }
  return parts.join('');
}

function detectCodeLanguage(preNode: HtmlElementNode): string {
  const checkClass = (classAttr: string | undefined): string => {
    const match = /(?:^|\s)language-([a-zA-Z0-9_+-]+)/.exec(classAttr ?? '');
    return match?.[1]?.toLowerCase() ?? '';
  };

  const onPre = checkClass(preNode.attrs['class']);
  if (onPre) {
    return onPre;
  }
  const firstCodeChild = preNode.children.find(
    (child): child is HtmlElementNode => child.kind === 'element' && child.tag === 'code',
  );
  return firstCodeChild ? checkClass(firstCodeChild.attrs['class']) : '';
}

function renderList(listNode: HtmlElementNode, indentLevel: number): string {
  const ordered = listNode.tag === 'ol';
  const startRaw = ordered ? Number.parseInt(listNode.attrs['start'] ?? '1', 10) : 1;
  let counter = Number.isInteger(startRaw) && startRaw > 0 ? startRaw : 1;
  const indent = '  '.repeat(indentLevel);
  const lines: string[] = [];

  for (const child of listNode.children) {
    if (child.kind === 'text') {
      continue;
    }
    if (child.tag !== 'li') {
      continue;
    }

    const marker = ordered ? `${counter}. ` : '- ';
    if (ordered) {
      counter += 1;
    }

    const inlineParts: HtmlNode[] = [];
    const nestedBlocks: HtmlElementNode[] = [];

    for (const liChild of child.children) {
      if (liChild.kind === 'element' && (liChild.tag === 'ul' || liChild.tag === 'ol')) {
        nestedBlocks.push(liChild);
      } else {
        inlineParts.push(liChild);
      }
    }

    const itemText = renderBlockSequence(inlineParts, indentLevel)
      .split('\n')
      .map((line, index) => (index === 0 ? line : `${indent}  ${line}`))
      .join('\n')
      .trim();

    if (itemText.length > 0 || nestedBlocks.length > 0) {
      lines.push(`${indent}${marker}${itemText}`.trimEnd());
    }
    for (const nested of nestedBlocks) {
      const renderedNested = renderList(nested, indentLevel + 1);
      if (renderedNested.length > 0) {
        lines.push(renderedNested);
      }
    }
  }

  return lines.join('\n');
}

function collectTableRows(tableNode: HtmlElementNode): {
  readonly caption: string;
  readonly rows: HtmlElementNode[];
} {
  const rows: HtmlElementNode[] = [];
  let caption = '';

  for (const child of tableNode.children) {
    if (child.kind !== 'element') {
      continue;
    }
    if (child.tag === 'caption' && caption.length === 0) {
      caption = renderHtmlNodesAsInlineText(child.children).replace(/\s+/g, ' ').trim();
      continue;
    }
    if (child.tag === 'colgroup' || child.tag === 'col') {
      continue;
    }
    if (child.tag === 'tr') {
      rows.push(child);
    } else if (child.tag === 'thead' || child.tag === 'tbody' || child.tag === 'tfoot') {
      for (const grandChild of child.children) {
        if (grandChild.kind === 'element' && grandChild.tag === 'tr') {
          rows.push(grandChild);
        }
      }
    }
  }
  return { caption, rows };
}

function renderTable(tableNode: HtmlElementNode): string {
  const { caption, rows: rowNodes } = collectTableRows(tableNode);
  if (rowNodes.length === 0) {
    throw new RemoteConversionError('leetcode', 'html', 'Malformed HTML: empty table element.');
  }

  const rows: string[][] = rowNodes.map((row) => {
    const cells = row.children.filter(
      (cell): cell is HtmlElementNode =>
        cell.kind === 'element' && (cell.tag === 'th' || cell.tag === 'td'),
    );
    return cells.map((cell) =>
      renderHtmlNodesAsInlineText(cell.children)
        .replace(/\r?\n+/g, ' ')
        .replace(/\|/g, '\\|')
        .trim(),
    );
  });

  const columnCount = rows[0]?.length ?? 0;
  if (columnCount === 0) {
    throw new RemoteConversionError(
      'leetcode',
      'html',
      'Malformed HTML: table contains no columns.',
    );
  }
  if (rows.some((row) => row.length !== columnCount)) {
    throw new RemoteConversionError(
      'leetcode',
      'html',
      'Malformed HTML: table rows have inconsistent column counts.',
    );
  }

  const headerRow = `| ${rows[0]!.join(' | ')} |`;
  const separatorRow = `| ${rows[0]!.map(() => '---').join(' | ')} |`;
  const bodyRows = rows.slice(1).map((row) => `| ${row.join(' | ')} |`);
  const tableMd = [headerRow, separatorRow, ...bodyRows].join('\n');
  return caption.length > 0 ? `*${caption}*\n\n${tableMd}` : tableMd;
}

function renderElementBlock(node: HtmlElementNode, listIndentLevel: number): string {
  switch (node.tag) {
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const level = Number(node.tag.slice(1));
      const text = renderHtmlNodesAsInlineText(node.children).replace(/\s+/g, ' ').trim();
      return text.length > 0 ? `${'#'.repeat(level)} ${text}` : '';
    }
    case 'hr':
      return '---';
    case 'pre': {
      const rawCode = extractPreformattedText(node.children)
        .replace(/^\n+/, '')
        .replace(/\n+$/, '');
      const lang = detectCodeLanguage(node);
      const fence = rawCode.includes('```') ? '````' : '```';
      return `${fence}${lang}\n${rawCode}\n${fence}`;
    }
    case 'ul':
    case 'ol':
      return renderList(node, listIndentLevel);
    case 'blockquote': {
      const inner = renderBlockSequence(node.children, listIndentLevel);
      if (inner.length === 0) {
        return '';
      }
      return inner
        .split('\n')
        .map((line) => (line.length > 0 ? `> ${line}` : '>'))
        .join('\n');
    }
    case 'table':
      return renderTable(node);
    case 'p':
    case 'div':
    case 'section':
    case 'article':
    case 'dl':
    case 'dt':
    case 'dd':
    case 'figure':
    case 'figcaption':
    case 'details':
    case 'summary':
    case 'center':
      return renderBlockSequence(node.children, listIndentLevel);
    default:
      return renderHtmlNodesAsInlineText([node]).trim();
  }
}

function renderBlockSequence(nodes: readonly HtmlNode[], listIndentLevel: number): string {
  const blocks: string[] = [];
  let inlineBuffer: HtmlNode[] = [];

  const flushInline = (): void => {
    if (inlineBuffer.length === 0) {
      return;
    }
    const text = renderHtmlNodesAsInlineText(inlineBuffer).trim();
    inlineBuffer = [];
    if (text.length > 0) {
      blocks.push(text);
    }
  };

  for (const node of nodes) {
    if (node.kind === 'element' && BLOCK_ELEMENTS.has(node.tag)) {
      flushInline();
      const rendered = renderElementBlock(node, listIndentLevel).trim();
      if (rendered.length > 0) {
        blocks.push(rendered);
      }
    } else {
      inlineBuffer.push(node);
    }
  }
  flushInline();

  return blocks.join('\n\n');
}

/**
 * Renders a pre-parsed sanitized HTML AST into clean Markdown.
 */
export function renderHtmlAstToMarkdown(nodes: readonly HtmlNode[]): string {
  return renderBlockSequence(nodes, 0).replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Converts sanitized LeetCode problem HTML into readable Markdown while preserving math
 * notation and rejecting malformed or unsupported HTML structures.
 */
export function convertLeetCodeHtmlToMarkdown(html: string): string {
  const ast = parseLeetCodeHtml(html);
  return renderHtmlAstToMarkdown(ast);
}
