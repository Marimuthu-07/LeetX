import type { ComparisonMode } from '../config/schema.js';

export const NAN_TAG = '__LEETX_NAN__';
export const INF_TAG = '__LEETX_INF__';
export const NEG_INF_TAG = '__LEETX_NEG_INF__';

const DEFAULT_ABS_TOLERANCE = 1e-5;
const DEFAULT_REL_TOLERANCE = 1e-5;

/**
 * Normalizes tagged special floating-point strings emitted by language harnesses
 * (`__LEETX_NAN__`, `__LEETX_INF__`, `__LEETX_NEG_INF__`) into JS numbers.
 */
export function normalizeHarnessValue(value: unknown): unknown {
  if (value === NAN_TAG) {
    return Number.NaN;
  }
  if (value === INF_TAG) {
    return Number.POSITIVE_INFINITY;
  }
  if (value === NEG_INF_TAG) {
    return Number.NEGATIVE_INFINITY;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeHarnessValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = normalizeHarnessValue(v);
    }
    return out;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  const normalized = normalizeHarnessValue(value);
  if (normalized === null) {
    return 'null';
  }
  if (typeof normalized === 'number') {
    if (Number.isNaN(normalized)) {
      return JSON.stringify(NAN_TAG);
    }
    if (normalized === Number.POSITIVE_INFINITY) {
      return JSON.stringify(INF_TAG);
    }
    if (normalized === Number.NEGATIVE_INFINITY) {
      return JSON.stringify(NEG_INF_TAG);
    }
    return JSON.stringify(Object.is(normalized, -0) ? 0 : normalized);
  }
  if (typeof normalized !== 'object') {
    return JSON.stringify(normalized);
  }
  if (Array.isArray(normalized)) {
    return `[${normalized.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(normalized as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function deepExactEqual(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) && Number.isNaN(b)) {
      return true;
    }
    // Treat -0 and +0 as equal.
    return a === b;
  }
  if (a === b) {
    return true;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepExactEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }

  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) {
      return false;
    }
    if (
      !deepExactEqual(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Compares numbers (or nested arrays of numbers) using combined absolute + relative tolerance.
 * Defined NaN behavior: NaN never compares equal to anything (including NaN) in float_tolerance mode.
 */
function deepFloatEqual(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) || Number.isNaN(b)) {
      return false;
    }
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      return a === b;
    }
    const diff = Math.abs(a - b);
    const threshold = Math.max(
      DEFAULT_ABS_TOLERANCE,
      DEFAULT_REL_TOLERANCE * Math.max(Math.abs(a), Math.abs(b)),
    );
    return diff <= threshold;
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepFloatEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }

  return deepExactEqual(a, b);
}

/**
 * Compares top-level array/list elements regardless of order by sorting canonical JSON strings.
 * Works for 1D arrays, 2D arrays (e.g. int[][]), and Lists.
 */
function unorderedArrayEqual(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  const sortedA = a.map((item) => canonicalJson(item)).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  const sortedB = b.map((item) => canonicalJson(item)).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));

  for (let i = 0; i < sortedA.length; i += 1) {
    if (sortedA[i] !== sortedB[i]) {
      return false;
    }
  }
  return true;
}

export function compareValues(
  expected: unknown,
  actual: unknown,
  mode: ComparisonMode = 'exact',
): boolean {
  const normExpected = normalizeHarnessValue(expected);
  const normActual = normalizeHarnessValue(actual);

  switch (mode) {
    case 'exact':
    case 'custom_json':
      return deepExactEqual(normExpected, normActual);
    case 'unordered_array':
      return unorderedArrayEqual(normExpected, normActual);
    case 'float_tolerance':
      return deepFloatEqual(normExpected, normActual);
  }
}
