import type { MethodParameter } from '../config/schema.js';
import { ConfigValidationError } from './errors.js';

const IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function assertBalancedBrackets(text: string, contextLabel: string): void {
  let angle = 0;
  let square = 0;
  let paren = 0;

  for (const ch of text) {
    switch (ch) {
      case '<':
        angle += 1;
        break;
      case '>':
        angle -= 1;
        break;
      case '[':
        square += 1;
        break;
      case ']':
        square -= 1;
        break;
      case '(':
        paren += 1;
        break;
      case ')':
        paren -= 1;
        break;
      default:
        break;
    }

    if (angle < 0 || square < 0 || paren < 0) {
      throw new ConfigValidationError(`Unbalanced brackets in ${contextLabel}: "${text}".`);
    }
  }

  if (angle !== 0 || square !== 0 || paren !== 0) {
    throw new ConfigValidationError(`Unclosed brackets in ${contextLabel}: "${text}".`);
  }
}

function splitTopLevelCommas(raw: string): string[] {
  const segments: string[] = [];
  let angle = 0;
  let square = 0;
  let paren = 0;
  let start = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    switch (ch) {
      case '<':
        angle += 1;
        break;
      case '>':
        angle -= 1;
        break;
      case '[':
        square += 1;
        break;
      case ']':
        square -= 1;
        break;
      case '(':
        paren += 1;
        break;
      case ')':
        paren -= 1;
        break;
      case ',':
        if (angle === 0 && square === 0 && paren === 0) {
          segments.push(raw.slice(start, i));
          start = i + 1;
        }
        break;
      default:
        break;
    }

    if (angle < 0 || square < 0 || paren < 0) {
      throw new ConfigValidationError(`Unbalanced brackets in parameter list: "${raw}".`);
    }
  }

  if (angle !== 0 || square !== 0 || paren !== 0) {
    throw new ConfigValidationError(`Unclosed brackets in parameter list: "${raw}".`);
  }

  segments.push(raw.slice(start));
  return segments;
}

export function validateMethodName(rawMethod: string): string {
  const trimmed = rawMethod.trim();
  if (!trimmed || !IDENTIFIER_REGEX.test(trimmed)) {
    throw new ConfigValidationError(
      `Invalid method name "${rawMethod}". Expected an identifier matching ${IDENTIFIER_REGEX.source}.`,
    );
  }
  return trimmed;
}

export function validateTypeExpression(rawType: string, label = 'type'): string {
  const trimmed = rawType.trim();
  if (!trimmed) {
    throw new ConfigValidationError(`Empty ${label} is not allowed.`);
  }
  assertBalancedBrackets(trimmed, `${label}`);
  return trimmed;
}

/**
 * Parses a comma-separated list of `name:type` pairs at bracket depth 0,
 * supporting nested generic/array types such as `Map<String,Integer>` or `List<List<Integer>>`.
 */
export function parseSignatureParams(rawParams: string): MethodParameter[] {
  const trimmed = rawParams.trim();
  if (!trimmed) {
    return [];
  }

  const segments = splitTopLevelCommas(trimmed);
  const seenNames = new Set<string>();
  const params: MethodParameter[] = [];

  for (const segment of segments) {
    const cleanSegment = segment.trim();
    if (!cleanSegment) {
      throw new ConfigValidationError(
        `Empty parameter entry in "${rawParams}". Remove leading, trailing, or consecutive commas.`,
      );
    }

    const colonIndex = cleanSegment.indexOf(':');
    if (colonIndex === -1) {
      throw new ConfigValidationError(
        `Invalid parameter "${cleanSegment}": expected "name:type" format.`,
      );
    }

    const name = cleanSegment.slice(0, colonIndex).trim();
    const rawType = cleanSegment.slice(colonIndex + 1).trim();

    if (!name) {
      throw new ConfigValidationError(`Empty parameter name in "${cleanSegment}".`);
    }
    if (!IDENTIFIER_REGEX.test(name)) {
      throw new ConfigValidationError(
        `Invalid parameter name "${name}" in "${cleanSegment}". Expected a valid identifier.`,
      );
    }
    if (!rawType) {
      throw new ConfigValidationError(`Empty parameter type for "${name}" in "${cleanSegment}".`);
    }
    if (seenNames.has(name)) {
      throw new ConfigValidationError(`Duplicate parameter name "${name}" in "${rawParams}".`);
    }

    const type = validateTypeExpression(rawType, `parameter type for "${name}"`);
    seenNames.add(name);
    params.push({ name, type });
  }

  return params;
}

export function isMutableSignatureType(type: string): boolean {
  return (
    type.endsWith('[]') ||
    /^List<.+>$/.test(type) ||
    type === 'ListNode' ||
    type === 'TreeNode'
  );
}

export function validateSignatureMutates(
  returnType: string,
  params: readonly MethodParameter[],
  rawMutates?: string,
): string | undefined {
  if (rawMutates !== undefined) {
    const trimmedMutates = rawMutates.trim();
    if (!trimmedMutates) {
      throw new ConfigValidationError('Invalid --mutates parameter name: cannot be empty.');
    }
    if (returnType !== 'void') {
      throw new ConfigValidationError(
        `--mutates is only valid when return type is "void", received "${returnType}".`,
      );
    }
    const targetParam = params.find((p) => p.name === trimmedMutates);
    if (!targetParam) {
      const available = params.map((p) => p.name).join(', ') || 'none';
      throw new ConfigValidationError(
        `--mutates parameter "${trimmedMutates}" not found in signature parameters (${available}).`,
      );
    }
    if (!isMutableSignatureType(targetParam.type)) {
      throw new ConfigValidationError(
        `--mutates target "${trimmedMutates}" has non-mutable type "${targetParam.type}"; expected an array or List type.`,
      );
    }
    return trimmedMutates;
  }

  if (returnType === 'void' && !params.some((p) => isMutableSignatureType(p.type))) {
    throw new ConfigValidationError(
      'Return type "void" requires --mutates <param> or at least one mutable array/List parameter.',
    );
  }

  return undefined;
}
