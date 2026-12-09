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

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;
const SPECIAL_FLOAT_TAG_SET = new Set(['__LEETX_NAN__', '__LEETX_INF__', '__LEETX_NEG_INF__']);

function extractListInnerType(type: string): string | undefined {
  if (!type.startsWith('List<') || !type.endsWith('>')) {
    return undefined;
  }
  let depth = 0;
  for (let i = 4; i < type.length; i += 1) {
    if (type[i] === '<') {
      depth += 1;
    } else if (type[i] === '>') {
      depth -= 1;
      if (depth === 0) {
        return i === type.length - 1 ? type.slice(5, -1).trim() : undefined;
      }
    }
  }
  return undefined;
}

function validateInt32(value: unknown, context: string): void {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ConfigValidationError(`Invalid ${context}: expected an integer, got ${JSON.stringify(value)}.`);
  }
  if (value < INT32_MIN || value > INT32_MAX) {
    throw new ConfigValidationError(
      `Invalid ${context}: integer ${value} is outside 32-bit signed int range [${INT32_MIN}, ${INT32_MAX}].`,
    );
  }
}

function validateSafeLong(value: unknown, context: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new ConfigValidationError(
      `Invalid ${context}: expected a safe integer within ±${Number.MAX_SAFE_INTEGER}, got ${JSON.stringify(value)}.`,
    );
  }
}

function validateDouble(value: unknown, context: string): void {
  if (typeof value === 'string' && SPECIAL_FLOAT_TAG_SET.has(value)) {
    return;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ConfigValidationError(
      `Invalid ${context}: expected a finite number (or __LEETX_NAN__ / __LEETX_INF__ / __LEETX_NEG_INF__), got ${JSON.stringify(value)}.`,
    );
  }
}

/**
 * Validates a JSON test case value (argument or expected return) against a signature type expression.
 * Supports primitives, 1D/nested arrays and `List<...>` types, `ListNode`, and `TreeNode`;
 * unrecognized custom types (e.g. `Map<...>`) are left unchecked.
 */
export function validateValueForSignatureType(
  value: unknown,
  rawType: string,
  context: string,
): void {
  const type = rawType.trim();

  if (type.endsWith('[]')) {
    if (!Array.isArray(value)) {
      throw new ConfigValidationError(
        `Invalid ${context}: expected an array for "${type}", got ${JSON.stringify(value)}.`,
      );
    }
    const elementType = type.slice(0, -2).trim();
    for (let i = 0; i < value.length; i += 1) {
      validateValueForSignatureType(value[i], elementType, `${context}[${i}]`);
    }
    return;
  }

  const listInner = extractListInnerType(type);
  if (listInner !== undefined) {
    if (!Array.isArray(value)) {
      throw new ConfigValidationError(
        `Invalid ${context}: expected an array for "${type}", got ${JSON.stringify(value)}.`,
      );
    }
    for (let i = 0; i < value.length; i += 1) {
      validateValueForSignatureType(value[i], listInner, `${context}[${i}]`);
    }
    return;
  }

  switch (type) {
    case 'int':
    case 'Integer':
      validateInt32(value, context);
      return;
    case 'long':
    case 'Long':
      validateSafeLong(value, context);
      return;
    case 'double':
    case 'Double':
      validateDouble(value, context);
      return;
    case 'boolean':
    case 'Boolean':
      if (typeof value !== 'boolean') {
        throw new ConfigValidationError(
          `Invalid ${context}: expected a boolean, got ${JSON.stringify(value)}.`,
        );
      }
      return;
    case 'char':
    case 'Character':
      if (typeof value !== 'string' || value.length !== 1) {
        throw new ConfigValidationError(
          `Invalid ${context}: expected a single-character string for "${type}", got ${JSON.stringify(value)}.`,
        );
      }
      return;
    case 'String':
      if (value !== null && typeof value !== 'string') {
        throw new ConfigValidationError(
          `Invalid ${context}: expected a string or null for "String", got ${JSON.stringify(value)}.`,
        );
      }
      return;
    case 'ListNode':
      if (value === null) {
        return;
      }
      if (!Array.isArray(value)) {
        throw new ConfigValidationError(
          `Invalid ${context}: expected an integer array or null for "ListNode", got ${JSON.stringify(value)}.`,
        );
      }
      for (let i = 0; i < value.length; i += 1) {
        validateInt32(value[i], `${context}[${i}]`);
      }
      return;
    case 'TreeNode':
      if (value === null) {
        return;
      }
      if (!Array.isArray(value)) {
        throw new ConfigValidationError(
          `Invalid ${context}: expected a level-order array or null for "TreeNode", got ${JSON.stringify(value)}.`,
        );
      }
      for (let i = 0; i < value.length; i += 1) {
        if (value[i] !== null) {
          validateInt32(value[i], `${context}[${i}]`);
        }
      }
      return;
    default:
      return;
  }
}
